import type { BatchItem } from "drizzle-orm/batch";
import { agentKey, type Core } from "../core.ts";
import { messages } from "../db/schema.ts";
import type { Scope } from "../events.ts";
import type { GroupEngine } from "../groups/engine.ts";
import { getGroupById } from "../groups/store.ts";
import type { TurnOutcome } from "../runner/turn.ts";
import { type AgentRow, conversationById, conversationSession, findAgentRow, withNotices } from "../store/conversations.ts";
import { loadAgent } from "./identity.ts";

/*
 * Entregar algo a um agente e acordá-lo: o texto entra na conversa em que ele estava (a direta ou a
 * de um grupo) e um turno dele roda logo que ele estiver livre. Se ele ainda estiver no turno em que
 * pediu, a entrega espera esse turno acabar (a fila do agente) e não se perde. O texto entra na
 * conversa quando o turno de entrega começa, depois do que ele já tinha dito.
 * Serve à resposta atrasada de uma consulta (ask_agent) e, depois, ao veredito de uma revisão.
 *
 * Na conversa fica uma nota em terceira pessoa, para quem lê (a pessoa e, no grupo, os colegas). O
 * turno que acorda quem recebe fala com ele, em segunda pessoa.
 *
 * Tudo é conferido na hora de rodar, com a vez na mão, porque a espera pode ser longa. Sem turno:
 * quem recebe está pausado (pausar segura o que o agente faz sozinho), ou o grupo parou no freio das
 * falas seguidas e espera a pessoa. A nota fica na conversa, e ele a lê no próximo turno. Quem recebe
 * foi excluído (mesmo que outro agente tenha sido criado depois com o mesmo nome) ou saiu do grupo: a
 * entrega é descartada.
 */

export type Delivery = {
  /** Quem recebe: o nome, a linha (o nome pode passar a outro agente) e a conversa em que ele estava. */
  slug: string;
  agentId: string;
  conversationId: string;
  /** Quem manda (para a conversa mostrar de quem é). */
  from: string;
  /** O que fica na conversa, para quem lê, em terceira pessoa. O título é a primeira linha. */
  note: { title: string; text: string };
  /** O que acorda quem recebe, em segunda pessoa. */
  call: { title: string; text: string };
  /** Continua um turno que só lia e avisava: o turno de entrega também só avisa. */
  readOnly?: boolean;
  /**
   * A nota é só um resumo (o veredito de uma revisão): no grupo, o chamado leva também o texto dele,
   * que as mensagens novas não trazem. Sem isto, o chamado só aponta para a nota.
   */
  noteIsSummary?: boolean;
  /**
   * Vai no mesmo lote da nota (a marca de que ela foi entregue): as duas ficam juntas ou nenhuma, e
   * uma queda do motor não duplica a nota.
   */
  withNote?: BatchItem<"sqlite">;
};

export async function deliver(core: Core, groups: GroupEngine, delivery: Delivery): Promise<TurnOutcome | undefined> {
  const { db, bus } = core;
  const conversation = await conversationById(db, delivery.conversationId);
  if (!conversation || conversation.archivedAt) return undefined;
  const writeNote = async (agentId: string | null, scope: Scope): Promise<void> => {
    const note = db.insert(messages).values({
      conversationId: conversation.id,
      author: "system",
      agentId,
      text: delivery.note.text,
      meta: { notice: "delivery", delivery: { from: delivery.from, title: delivery.note.title } },
    });
    if (delivery.withNote) await db.batch([note, delivery.withNote]);
    else await note;
    bus.changed("messages", scope);
  };

  if (conversation.groupId) {
    const group = await getGroupById(db, conversation.groupId);
    if (!group) return undefined;
    // A nota é do grupo, sem dono: entra no que todos leem, inclusive quem perguntou.
    const scope: Scope = { kind: "group", slug: group.slug };
    const call = delivery.noteIsSummary
      ? `[${delivery.call.title}]\n\n${delivery.call.text}\n\nResponda no grupo.`
      : `[${delivery.call.title}]\nEstá nas mensagens novas acima. Continue o que dependia disso e responda no grupo.`;
    return groups.wake(group, delivery.slug, call, {
      delivery: { agentId: delivery.agentId, note: () => writeNote(null, scope) },
      ...(delivery.readOnly ? { readOnly: true } : {}),
    });
  }

  return wakeInChat(core, {
    slug: delivery.slug,
    conversationId: conversation.id,
    prompt: `[${delivery.call.title}]\n\n${delivery.call.text}\n\nContinue o que dependia disso e diga para a pessoa o que fez.`,
    onStart: (agentRow) => writeNote(agentRow.id, { kind: "agent", slug: delivery.slug }),
    ...(delivery.readOnly ? { readOnly: true } : {}),
  });
}

/**
 * Acorda um agente na conversa direta dele, logo que ele estiver livre: um retorno agendado, uma
 * entrega. Confere tudo com a vez na mão, porque a espera pode ser longa: ele pode ter sido pausado
 * ou excluído (e outro criado com o mesmo nome), e o turno anterior pode ter trocado a sessão.
 * Devolve undefined quando não rodou.
 */
export async function wakeInChat(
  core: Core,
  input: {
    slug: string;
    conversationId: string;
    prompt: string;
    /** No começo do turno, depois de juntar os avisos: grava o que o prompt já leva (a nota de uma entrega). */
    onStart?: (agentRow: AgentRow) => Promise<void>;
    /** Conferido com a vez na mão: false desiste (uma retomada cancelada enquanto esperava a vez). */
    wanted?: () => Promise<boolean>;
    readOnly?: boolean;
  },
): Promise<TurnOutcome | undefined> {
  const { db, engine } = core;
  return engine.queue.run([agentKey(input.slug)], async () => {
    const agentRow = await findAgentRow(db, input.slug);
    const conversation = await conversationById(db, input.conversationId);
    if (!agentRow || agentRow.deletedAt || !conversation || conversation.archivedAt || conversation.agentId !== agentRow.id) return undefined;
    if (input.wanted && !(await input.wanted())) return undefined;
    // Os avisos antes da nota: ela vai no prompt e não se repete entre eles. Sem turno (pausado), ela
    // fica na conversa e entra nos avisos do próximo turno.
    const prompt = await withNotices(db, conversation.id, agentRow.id, input.prompt);
    await input.onStart?.(agentRow);
    if (agentRow.pausedAt) return undefined;
    const agent = await loadAgent(input.slug);
    return engine.execute({
      agent,
      agentRow,
      conversationId: conversation.id,
      scope: { kind: "agent", slug: input.slug },
      trigger: "followup",
      mode: "unattended",
      ...(input.readOnly ? { readOnly: true } : {}),
      prompt,
      cwd: agent.workspace,
      session: conversationSession(db, conversation),
    });
  });
}
