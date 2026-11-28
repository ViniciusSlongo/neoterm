import { agentKey, type Core } from "../core.ts";
import { messages } from "../db/schema.ts";
import type { Scope } from "../events.ts";
import type { GroupEngine } from "../groups/engine.ts";
import { getGroupById } from "../groups/store.ts";
import type { TurnOutcome } from "../runner/turn.ts";
import { conversationById, conversationSession, findAgentRow, withNotices } from "../store/conversations.ts";
import { loadAgent } from "./identity.ts";

/*
 * Entregar algo a um agente e acordá-lo: um turno dele roda com o texto no prompt, na conversa em
 * que ele estava (a direta ou a de um grupo), logo que ele estiver livre. Se ele ainda estiver no
 * turno em que pediu, a entrega espera esse turno acabar (a fila do agente) e não se perde. O texto
 * entra na conversa quando o turno de entrega começa, depois do que ele já tinha dito.
 * Serve à resposta atrasada de uma consulta (ask_agent) e, depois, ao veredito de uma revisão.
 *
 * Pausado ou excluído na hora de rodar: o texto fica na conversa, sem turno (pausar segura o que o
 * agente faz sozinho).
 */

export type Delivery = {
  /** Quem recebe, e a conversa em que ele estava. */
  slug: string;
  conversationId: string;
  /** Quem manda (para a conversa mostrar de quem é). */
  from: string;
  /** O que é, numa linha: o título da mensagem e o começo do prompt. */
  title: string;
  text: string;
};

export async function deliver(core: Core, groups: GroupEngine, delivery: Delivery): Promise<TurnOutcome | undefined> {
  const { db, bus, engine } = core;
  const conversation = await conversationById(db, delivery.conversationId);
  if (!conversation || conversation.archivedAt) return undefined;
  // Em nome de quem recebe: o grupo não a lê de novo como fala nova, e os avisos do próximo turno
  // não a repetem (o turno de entrega já a leva no prompt).
  const record = async (agentId: string, scope: Scope) => {
    await db.insert(messages).values({
      conversationId: conversation.id,
      author: "system",
      agentId,
      text: delivery.text,
      meta: { notice: "delivery", delivery: { from: delivery.from, title: delivery.title } },
    });
    bus.changed("messages", scope);
  };

  if (conversation.groupId) {
    const group = await getGroupById(db, conversation.groupId);
    if (!group) return undefined;
    return groups.wake(group, delivery.slug, wakePrompt(delivery, "responda no grupo"), (agentId) => record(agentId, { kind: "group", slug: group.slug }));
  }

  return engine.queue.run([agentKey(delivery.slug)], async () => {
    // Confere com a vez na mão: ele pode ter sido pausado enquanto a entrega esperava, e o turno
    // anterior pode ter trocado a sessão da conversa.
    const current = await findAgentRow(db, delivery.slug);
    const fresh = await conversationById(db, delivery.conversationId);
    if (!current || current.deletedAt || !fresh || fresh.archivedAt) return undefined;
    await record(current.id, { kind: "agent", slug: delivery.slug });
    if (current.pausedAt) return undefined;
    const agent = await loadAgent(delivery.slug);
    return engine.execute({
      agent,
      agentRow: current,
      conversationId: fresh.id,
      scope: { kind: "agent", slug: delivery.slug },
      trigger: "followup",
      mode: "unattended",
      prompt: await withNotices(db, fresh.id, current.id, wakePrompt(delivery, "diga para a pessoa o que fez")),
      cwd: agent.workspace,
      session: conversationSession(db, fresh),
    });
  });
}

function wakePrompt(delivery: Delivery, close: string): string {
  return `[${delivery.title}]\n\n${delivery.text}\n\nContinue o que dependia disso e ${close}.`;
}
