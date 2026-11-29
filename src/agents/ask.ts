import { agentKey, type Core } from "../core.ts";
import { errorMessage } from "../db/client.ts";
import { messages } from "../db/schema.ts";
import type { ToolCaller } from "../mcp/hub.ts";
import { describeWhen } from "../routines/schedule.ts";
import { type PlanUsage, planLimitRetryAt } from "../runner/claude.ts";
import { getGroupById } from "../groups/store.ts";
import { agentRowById, conversationById, conversationSession, ensureAgentRow, mainConversation, withNotices } from "../store/conversations.ts";
import {
  CONSULT_MAX_PENDING,
  type Consult,
  claimConsult,
  consultById,
  deferConsult,
  enqueueConsult,
  finishConsult,
  headOf,
  interruptRunning,
  markDelivered,
  markQuestionWritten,
  owedConsults,
  pendingFrom,
  pendingTo,
  pendingTwin,
  queuedTargets,
  stopAwaiting,
} from "./consults.ts";
import type { Delivery } from "./deliver.ts";
import { AgentNotFound, AgentProblem, listAgents, loadAgent } from "./identity.ts";

/*
 * Um agente consulta outro (a ferramenta ask_agent). O consultado responde num turno dele, na conversa
 * dele com a pessoa, e a resposta volta para quem perguntou. Toda pergunta passa pela fila do
 * consultado (src/agents/consults.ts), guardada no banco.
 *
 * LIVRE OU OCUPADO. Com o consultado livre e sem fila, a pergunta roda na hora e a chamada espera a
 * resposta até ASK_WAIT_MS: o Claude Code de quem chama desiste de uma ferramenta em 60 s ("The
 * operation timed out."). Passado isso, a chamada volta dizendo que a resposta está a caminho. Com
 * ele ocupado, a chamada volta na hora, com a pergunta na fila. Nos dois casos a resposta que não
 * voltou na chamada entra depois na conversa de quem perguntou, que é acordado para continuar
 * (src/agents/deliver.ts).
 *
 * QUEM FAZ A FILA ANDAR. Um despacho por consultado, em ordem de chegada: espera ele ficar livre,
 * pega a vez dele e roda a primeira da fila. Só entra na vez dele com ele livre, então a conversa da
 * pessoa nunca fica atrás de mais de uma consulta; e quem pergunta nunca segura a própria vez
 * esperando a de outro mais que ASK_WAIT_MS, então ninguém trava em círculo. A varredura de 30 s
 * (src/routines/scheduler.ts) chama de novo o que esperava a renovação do plano.
 *
 * AS PROTEÇÕES:
 * - Ninguém consulta a si mesmo, nem um agente pausado (recusa na hora).
 * - Sem cadeia: quem responde uma consulta não consulta mais ninguém (profundidade 1).
 * - A mesma pergunta não entra duas vezes na fila, e cada agente tem no máximo CONSULT_MAX_PENDING
 *   perguntas esperando resposta.
 * - Uma consulta que para no limite do plano volta para a fila até a renovação, sem gastar turnos
 *   até lá. Uma que o motor interrompeu não roda de novo sozinha: quem perguntou fica sabendo.
 */

export const ASK_WAIT_MS = 45_000;

export class AskRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AskRefused";
  }
}

/**
 * Respondeu na chamada; não conseguiu; ainda trabalha nisso e a resposta vai ser entregue
 * (`pending`); ou a pergunta está na fila e a resposta vai ser entregue (`queued`).
 */
export type AskResult =
  | { status: "answered"; text: string }
  | { status: "failed"; reason: string }
  | { status: "pending"; reason: string }
  | { status: "queued"; reason: string };

const LATER = "a resposta chega nesta conversa e você vai ser acordado para continuar; não pergunte de novo";

async function others(slug: string): Promise<string> {
  const names = (await listAgents()).agents.map((agent) => agent.slug).filter((name) => name !== slug);
  return names.length ? names.join(", ") : "nenhum";
}

export class Consults {
  readonly #core: Core;
  readonly #deliver: (delivery: Delivery) => Promise<unknown>;
  readonly #planUsage: () => PlanUsage | null;
  readonly #waitMs: number;
  /** Os consultados com um despacho andando; e os que pediram outro enquanto isso. */
  readonly #draining = new Set<string>();
  readonly #again = new Set<string>();
  /** Chamadas esperando a consulta delas mudar (terminar ou voltar para a fila). */
  readonly #waiters = new Map<string, () => void>();
  #stopped = false;

  constructor(
    core: Core,
    options: { deliver: (delivery: Delivery) => Promise<unknown>; planUsage?: () => PlanUsage | null; waitMs?: number },
  ) {
    this.#core = core;
    this.#deliver = options.deliver;
    this.#planUsage = options.planUsage ?? (() => null);
    this.#waitMs = options.waitMs ?? ASK_WAIT_MS;
  }

  async ask(caller: ToolCaller, to: string, question: string): Promise<AskResult> {
    const { db, engine } = this.#core;
    const slug = to.trim().replace(/^@/, "");
    if (slug === caller.slug) throw new AskRefused("você não pode consultar a si mesmo");
    if ((caller.depth ?? 0) >= 1) {
      throw new AskRefused("você está respondendo a uma consulta de outro agente e não pode consultar mais ninguém agora; responda com o que sabe");
    }
    try {
      await loadAgent(slug);
    } catch (error) {
      if (error instanceof AgentNotFound) throw new AskRefused(`não existe agente "${slug}". Os que existem: ${await others(caller.slug)}`);
      if (error instanceof AgentProblem) throw new AskRefused(`${slug} está com um problema e não pode responder: ${error.message}`);
      throw error;
    }
    const target = await ensureAgentRow(db, slug);
    if (target.pausedAt) throw new AskRefused(`${slug} está pausado`);

    if ((await pendingFrom(db, caller.agentId)) >= CONSULT_MAX_PENDING) {
      throw new AskRefused(`você já tem ${CONSULT_MAX_PENDING} perguntas esperando resposta de outros agentes; espere elas chegarem`);
    }
    const working = engine.queue.depth(agentKey(slug)) > 0;
    const busy = working || (await pendingTo(db, target.id)) > 0;
    const consult = await enqueueConsult(db, {
      from: { id: caller.agentId, slug: caller.slug },
      to: { id: target.id, slug },
      conversationId: caller.conversationId,
      question,
      readOnly: caller.readOnly === true,
      awaiting: !busy,
    });
    if (!consult) {
      // A mesma pergunta já espera: o índice das pendentes não a deixa entrar duas vezes.
      const twin = await pendingTwin(db, { fromAgentId: caller.agentId, toAgentId: target.id, conversationId: caller.conversationId, question });
      return twin ? twinResult(twin) : { status: "failed", reason: `não consegui pôr a pergunta na fila de ${slug}; tente de novo` };
    }
    if (busy) {
      const ahead = await pendingTo(db, target.id, consult.createdAt);
      this.#kick(target.id);
      const position = ahead > 0 ? ` (${ahead} ${ahead === 1 ? "pergunta" : "perguntas"} na frente da sua)` : "";
      const why = working ? `${slug} está ocupado agora, e sua pergunta entrou na fila dele` : `${slug} já tem perguntas na fila, e a sua entrou atrás delas`;
      return { status: "queued", reason: `${why}${position}. Ela vai para ele quando ele ficar livre; ${LATER}` };
    }

    const changed = this.#watch(consult.id);
    this.#kick(target.id);
    // A espera acabou sem resposta: daqui em diante ela é entregue depois. Se a consulta terminou
    // nesse meio-tempo, o banco diz (quem marca primeiro ganha) e a resposta volta na chamada.
    if ((await changed) === "timeout" && (await stopAwaiting(db, consult.id))) {
      return { status: "pending", reason: `${slug} ainda está trabalhando nisso. A resposta vai chegar nesta conversa quando ele terminar, e você vai ser acordado para continuar; não pergunte de novo` };
    }
    const now = this.#core.now();
    const row = await consultById(db, consult.id);
    if (!row) return { status: "failed", reason: `a consulta a ${slug} sumiu` };
    switch (row.status) {
      case "answered":
        return { status: "answered", text: row.answer ?? "" };
      case "queued":
        return {
          status: "queued",
          reason: `${slug} não pôde responder agora porque o plano chegou ao limite. A pergunta volta para a fila dele e roda de novo depois da renovação (${describeWhen(row.notBefore ?? now, caller.timeZone, now)}); ${LATER}`,
        };
      default:
        return { status: "failed", reason: `${slug} não conseguiu responder: ${row.error ?? "erro desconhecido"}` };
    }
  }

  /** Faz andar a fila de cada consultado que tem perguntas esperando (a varredura de 30 s, e ao ligar). */
  async sweep(): Promise<void> {
    for (const id of await queuedTargets(this.#core.db)) this.#kick(id);
  }

  /**
   * Ao ligar, antes da varredura: a consulta que rodava foi interrompida (não roda de novo), e o que
   * ficou devido é entregue agora. As que estavam na fila voltam a andar.
   */
  async recover(): Promise<void> {
    const { db, now } = this.#core;
    await interruptRunning(db, now());
    for (const row of await owedConsults(db)) void this.#deliverOwed(row);
    await this.sweep();
  }

  stop(): void {
    this.#stopped = true;
  }

  #watch(id: string): Promise<"changed" | "timeout"> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#waiters.delete(id);
        resolve("timeout");
      }, this.#waitMs);
      this.#waiters.set(id, () => {
        clearTimeout(timer);
        this.#waiters.delete(id);
        resolve("changed");
      });
    });
  }

  #kick(toAgentId: string): void {
    if (this.#stopped) return;
    if (this.#draining.has(toAgentId)) {
      this.#again.add(toAgentId);
      return;
    }
    this.#draining.add(toAgentId);
    void this.#drain(toAgentId)
      .catch((error: unknown) => console.error(`fila de consultas: ${errorMessage(error)}`))
      .finally(() => {
        this.#draining.delete(toAgentId);
        if (this.#again.delete(toAgentId)) this.#kick(toAgentId);
      });
  }

  /** Roda a fila de um consultado, uma pergunta por vez, até ela acabar ou esperar a renovação do plano. */
  async #drain(toAgentId: string): Promise<void> {
    const { db, engine } = this.#core;
    for (;;) {
      if (this.#stopped) return;
      const head = await headOf(db, toAgentId);
      if (!head) return;
      // Esperando a renovação do plano: a varredura volta depois. As de trás esperam atrás dela.
      if (head.notBefore && head.notBefore > this.#core.now()) return;
      const key = agentKey(head.toSlug);
      // Só com ele livre: o que a pessoa ou outra parte mandou antes vai primeiro.
      await engine.queue.idle(key);
      if (engine.queue.depth(key) > 0) continue;
      const settled = await engine.queue.run([key], () => this.#run(head.id));
      if (settled) this.#settled(settled);
    }
  }

  /** Uma consulta, com a vez do consultado na mão. Devolve como ela ficou (undefined: nada mudou). */
  async #run(id: string): Promise<Consult | undefined> {
    const { db, bus, engine, now } = this.#core;
    const consult = await claimConsult(db, id, now());
    if (!consult) return undefined;
    const fail = (error: string, runId?: string) => finishConsult(db, id, { status: "failed", error, ...(runId ? { runId } : {}) }, now());
    try {
      // Tudo conferido agora, porque a espera na fila pode ter sido longa.
      const asker = await agentRowById(db, consult.fromAgentId);
      const conversation = await conversationById(db, consult.conversationId);
      const group = conversation?.groupId ? await getGroupById(db, conversation.groupId) : undefined;
      const leftGroup = Boolean(conversation?.groupId) && !group?.members.some((member) => member.agent.id === consult.fromAgentId);
      if (!asker || asker.deletedAt || !conversation || conversation.archivedAt || leftGroup) {
        // Quem perguntou saiu de cena (ou do grupo onde perguntou): não há a quem responder.
        return await finishConsult(db, id, { status: "cancelled" }, now());
      }
      const target = await agentRowById(db, consult.toAgentId);
      if (!target || target.deletedAt) return await fail(`${consult.toSlug} foi excluído antes de responder`);
      if (target.pausedAt) return await fail(`${consult.toSlug} foi pausado antes de responder`);
      const agent = await loadAgent(target.slug);
      const main = await mainConversation(db, target.id);
      // Os avisos da conversa dele vão neste turno, como em qualquer outro; senão a resposta desta
      // consulta viraria a "última resposta", e o próximo turno não os veria.
      const prompt = await withNotices(db, main.id, target.id, consultPrompt(consult));
      if (!consult.questionMessageId) {
        // A pergunta fica na conversa do consultado, assinada por quem perguntou; uma vez só.
        const messageId = crypto.randomUUID();
        await db.batch([
          db.insert(messages).values({
            id: messageId,
            conversationId: main.id,
            author: "agent",
            agentId: asker.id,
            text: consult.question,
            meta: { fromAgent: consult.fromSlug },
          }),
          markQuestionWritten(db, id, messageId),
        ]);
        bus.changed("messages", { kind: "agent", slug: target.slug });
      }
      const outcome = await engine.execute({
        agent,
        agentRow: target,
        conversationId: main.id,
        scope: { kind: "agent", slug: target.slug },
        trigger: "agent",
        mode: "unattended",
        depth: 1,
        prompt,
        cwd: agent.workspace,
        session: conversationSession(db, main),
      });
      if (outcome.ok) return await finishConsult(db, id, { status: "answered", answer: outcome.text, runId: outcome.runId }, now());
      const error = outcome.error ?? "erro desconhecido";
      const retryAt = planLimitRetryAt(error, now(), this.#planUsage());
      if (retryAt) return await deferConsult(db, id, retryAt, outcome.runId);
      return await fail(error, outcome.runId);
    } catch (error) {
      return await fail(errorMessage(error));
    }
  }

  /** A consulta mudou: acorda a chamada que a esperava, e entrega o que ficou devido. */
  #settled(consult: Consult): void {
    this.#waiters.get(consult.id)?.();
    if (consult.delivery === "owed") void this.#deliverOwed(consult);
  }

  /**
   * A nota e a marca de entregue vão juntas. Se não houver nota (quem perguntou saiu de cena), a
   * entrega também acabou; se a entrega falhar, fica devida para o próximo início do motor.
   */
  async #deliverOwed(consult: Consult): Promise<void> {
    const { db } = this.#core;
    try {
      await this.#deliver({ ...consultDelivery(consult), withNote: markDelivered(db, consult.id) });
      await markDelivered(db, consult.id);
    } catch (error) {
      console.error(`fila de consultas: não entreguei a ${consult.fromSlug} o resultado da consulta a ${consult.toSlug}: ${errorMessage(error)}`);
    }
  }
}

function twinResult(twin: Consult): AskResult {
  return {
    status: "queued",
    reason:
      twin.status === "running"
        ? `${twin.toSlug} já está respondendo essa pergunta; ${LATER}`
        : `essa pergunta já está na fila de ${twin.toSlug}; ${LATER}`,
  };
}

function consultPrompt(consult: Consult): string {
  return [
    `${consult.fromSlug}, outro agente do neoterm, te consulta pela ferramenta ask_agent:`,
    "",
    consult.question,
    "",
    `Sua resposta volta direto para ${consult.fromSlug}. Responda objetivamente o que ele perguntou.`,
  ].join("\n");
}

/** O que entregar a quem perguntou: a nota para a conversa e o chamado que o acorda. */
function consultDelivery(consult: Consult): Delivery {
  const { fromSlug: asker, toSlug: target } = consult;
  const asked = consult.question.length > 300 ? `${consult.question.slice(0, 299)}…` : consult.question;
  let result: string;
  let note: string;
  let call: string;
  if (consult.status === "answered") {
    result = `${target} respondeu:\n\n${consult.answer ?? ""}`;
    note = `Resposta de ${target} à consulta de ${asker}`;
    call = `Resposta de ${target} à sua consulta pelo ask_agent`;
  } else if (consult.status === "interrupted") {
    result = `O neoterm reiniciou enquanto ${target} respondia, e a resposta se perdeu. Pergunte de novo se ainda precisar.`;
    note = `A consulta de ${asker} a ${target} foi interrompida`;
    call = `Sua consulta a ${target} foi interrompida`;
  } else {
    result = `Erro: ${consult.error ?? "erro desconhecido"}`;
    note = `${target} não conseguiu responder à consulta de ${asker}`;
    call = `${target} não conseguiu responder à sua consulta`;
  }
  return {
    slug: asker,
    agentId: consult.fromAgentId,
    conversationId: consult.conversationId,
    from: target,
    note: { title: note, text: `${asker} perguntou a ${target}: ${asked}\n\n${result}` },
    call: { title: call, text: `Você perguntou: ${asked}\n\n${result}` },
    ...(consult.readOnly ? { readOnly: true } : {}),
  };
}
