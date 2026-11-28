import { agentKey, type Core } from "../core.ts";
import { errorMessage } from "../db/client.ts";
import { messages } from "../db/schema.ts";
import type { ToolCaller } from "../mcp/hub.ts";
import type { Delivery } from "./deliver.ts";
import { conversationSession, ensureAgentRow, mainConversation } from "../store/conversations.ts";
import { AgentNotFound, AgentProblem, listAgents, loadAgent } from "./identity.ts";

/*
 * Um agente consulta outro fora de um grupo (a ferramenta ask_agent). O consultado responde num
 * turno dele, na conversa dele com a pessoa, e a resposta volta para quem perguntou.
 *
 * AS PROTEÇÕES, e por quê:
 * - Ninguém consulta a si mesmo.
 * - Quem está ocupado (num turno ou com algo na fila) ou pausado recusa na hora. Quem pergunta
 *   segura a própria fila enquanto espera; se o outro estivesse esperando por ele, os dois
 *   travariam. Recusar em vez de esperar corta isso.
 * - Sem cadeia: quem responde uma consulta não consulta mais ninguém (profundidade 1).
 * - Antes do corte do Claude Code: quem chama uma ferramenta desiste dela em 60 s ("The operation
 *   timed out."). O neoterm espera a resposta só até ASK_WAIT_MS; passado disso, devolve que ela
 *   está a caminho, e quando o consultado termina a resposta é entregue na conversa de quem
 *   perguntou, que é acordado para continuar (src/agents/deliver.ts).
 */

export const ASK_WAIT_MS = 45_000;

export class AskRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AskRefused";
  }
}

/** Respondeu dentro da espera, não conseguiu, ou ainda trabalha nisso e a resposta vai ser entregue. */
export type AskResult =
  | { status: "answered"; text: string }
  | { status: "failed"; reason: string }
  | { status: "pending"; reason: string };

type Settled = { ok: true; text: string } | { ok: false; error: string };

async function others(slug: string): Promise<string> {
  const names = (await listAgents()).agents.map((agent) => agent.slug).filter((name) => name !== slug);
  return names.length ? names.join(", ") : "nenhum";
}

export async function askAgent(
  core: Core,
  caller: ToolCaller,
  to: string,
  question: string,
  options: { waitMs?: number; deliver: (delivery: Delivery) => Promise<unknown> },
): Promise<AskResult> {
  const target = to.trim().replace(/^@/, "");
  if (target === caller.slug) throw new AskRefused("você não pode consultar a si mesmo");
  if ((caller.depth ?? 0) >= 1) {
    throw new AskRefused("você está respondendo a uma consulta de outro agente e não pode consultar mais ninguém agora; responda com o que sabe");
  }
  let agent;
  try {
    agent = await loadAgent(target);
  } catch (error) {
    if (error instanceof AgentNotFound) throw new AskRefused(`não existe agente "${target}". Os que existem: ${await others(caller.slug)}`);
    if (error instanceof AgentProblem) throw new AskRefused(`${target} está com um problema e não pode responder: ${error.message}`);
    throw error;
  }
  const row = await ensureAgentRow(core.db, agent.slug);
  if (row.pausedAt) throw new AskRefused(`${agent.slug} está pausado`);
  if (core.engine.queue.depth(agentKey(agent.slug)) > 0) {
    throw new AskRefused(`${agent.slug} está ocupado agora; tente de novo daqui a pouco (ou agende um retorno com schedule_followup)`);
  }

  const turn = core.engine.queue.run([agentKey(agent.slug)], async () => {
    const conversation = await mainConversation(core.db, row.id);
    // A pergunta fica na conversa do consultado, assinada por quem perguntou.
    await core.db.insert(messages).values({
      conversationId: conversation.id,
      author: "agent",
      agentId: caller.agentId,
      text: question,
      meta: { fromAgent: caller.slug },
    });
    core.bus.changed("messages", { kind: "agent", slug: agent.slug });
    return core.engine.execute({
      agent,
      agentRow: row,
      conversationId: conversation.id,
      scope: { kind: "agent", slug: agent.slug },
      trigger: "agent",
      mode: "unattended",
      depth: 1,
      prompt: [
        `${caller.slug}, outro agente do neoterm, te consulta pela ferramenta ask_agent:`,
        "",
        question,
        "",
        `Sua resposta volta direto para ${caller.slug}. Responda objetivamente o que ele perguntou.`,
      ].join("\n"),
      cwd: agent.workspace,
      session: conversationSession(core.db, conversation),
    });
  });

  // O fim do turno dele, uma vez só: a resposta ou o erro.
  const settled = turn.then(
    (outcome): Settled => (outcome.ok ? { ok: true, text: outcome.text } : { ok: false, error: outcome.error ?? "erro desconhecido" }),
    (error: unknown): Settled => ({ ok: false, error: errorMessage(error) }),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waited = new Promise<"later">((resolve) => {
    timer = setTimeout(() => resolve("later"), options.waitMs ?? ASK_WAIT_MS);
  });
  const first = await Promise.race([settled, waited]);
  clearTimeout(timer);
  if (first !== "later") {
    return first.ok ? { status: "answered", text: first.text } : { status: "failed", reason: `${agent.slug} não conseguiu responder: ${first.error}` };
  }

  // Passou da espera: a resposta segue para a conversa de quem perguntou quando ele terminar.
  const asked = question.length > 300 ? `${question.slice(0, 299)}…` : question;
  void settled.then((late) => {
    const answer = late.ok ? `${agent.slug} respondeu:\n\n${late.text}` : `Erro: ${late.error}`;
    return options
      .deliver({
        slug: caller.slug,
        agentId: caller.agentId,
        conversationId: caller.conversationId,
        from: agent.slug,
        note: {
          title: late.ok ? `Resposta de ${agent.slug} à consulta de ${caller.slug}` : `${agent.slug} não conseguiu responder à consulta de ${caller.slug}`,
          text: `${caller.slug} perguntou a ${agent.slug}: ${asked}\n\n${answer}`,
        },
        call: {
          title: late.ok ? `Resposta de ${agent.slug} à sua consulta pelo ask_agent` : `${agent.slug} não conseguiu responder à sua consulta`,
          text: `Você perguntou: ${asked}\n\n${answer}`,
        },
        ...(caller.readOnly ? { readOnly: true } : {}),
      })
      .catch((error: unknown) => console.error(`ask_agent: não entreguei a resposta de ${agent.slug} a ${caller.slug}: ${errorMessage(error)}`));
  });
  return {
    status: "pending",
    reason: `${agent.slug} ainda está trabalhando nisso. A resposta vai chegar nesta conversa quando ele terminar, e você vai ser acordado para continuar; não pergunte de novo`,
  };
}
