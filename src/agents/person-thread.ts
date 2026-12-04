import { and, asc, desc, eq, gt, lt, sql } from "drizzle-orm";
import type { Database } from "../db/client.ts";
import { messages, runs } from "../db/schema.ts";

/*
 * AS MENSAGENS DA PESSOA DEPOIS DA COMPACTAÇÃO. Quando a conversa enche, o Claude Code a troca por um
 * resumo. Da segunda vez em diante, ele resume o resumo anterior, e o que a pessoa disse lá atrás se
 * perde: medido em 04/12/2026, o resumo do crm-leader trazia 94% das mensagens dela na primeira
 * compactação e 1% na 14ª, sem regras como "sempre chamar o crm-ops para fazer os deploy".
 *
 * Então, depois de uma compactação, o prompt de cada turno leva de volta, palavra por palavra, tudo o
 * que a pessoa escreveu na conversa até ela (o Codex, da OpenAI, faz o mesmo, até 20 mil tokens). Só
 * até a última compactação: o que veio depois ainda está na conversa. E o bloco só muda quando ela
 * compacta de novo, para não quebrar o cache do prompt de um turno para o outro.
 */

/** Uma mensagem maior que isto entra cortada. */
export const PERSON_MESSAGE_CHARS = 4_000;
/** O bloco inteiro, perto de 15 mil tokens. Passando, as mensagens mais antigas ficam de fora. */
export const PERSON_THREAD_CHARS = 60_000;

export type PersonMessage = { at: Date; text: string };

/** O que vai no prompt: as mensagens, em ordem, e quantas das mais antigas ficaram de fora. */
export type PersonThread = {
  messages: { at: Date; text: string; /** O tamanho original, quando a mensagem foi cortada. */ cutFrom?: number }[];
  omitted: number;
};

/** Escolhe, das mais novas para as mais antigas, as que cabem; devolve em ordem. */
export function selectPersonThread(
  said: PersonMessage[],
  limits: { message: number; total: number } = { message: PERSON_MESSAGE_CHARS, total: PERSON_THREAD_CHARS },
): PersonThread {
  const kept: PersonThread["messages"] = [];
  let used = 0;
  for (let index = said.length - 1; index >= 0; index--) {
    const { at, text } = said[index]!;
    const entry = text.length > limits.message ? { at, text: text.slice(0, limits.message), cutFrom: text.length } : { at, text };
    if (used + entry.text.length > limits.total) return { messages: kept.reverse(), omitted: index + 1 };
    used += entry.text.length;
    kept.push(entry);
  }
  return { messages: kept.reverse(), omitted: 0 };
}

export function renderPersonThread(thread: PersonThread, timeZone: string): string {
  const parts = [
    "O que a pessoa escreveu nesta conversa até a última compactação, palavra por palavra e em ordem. O resumo da conversa pode ter perdido parte disto; aqui está o original. Quando duas mensagens se contradizem, vale a mais recente, e o que ela disser daqui para frente vale mais que tudo aqui.",
  ];
  if (thread.omitted === 1) parts.push("A mensagem mais antiga não coube aqui; ela está no histórico do neoterm.");
  if (thread.omitted > 1) parts.push(`As ${thread.omitted} mensagens mais antigas não couberam aqui; elas estão no histórico do neoterm.`);
  for (const message of thread.messages) {
    const cut = message.cutFrom
      ? `\n(… cortada aqui: a mensagem tem ${message.cutFrom.toLocaleString("pt-BR")} caracteres, e o texto inteiro está no histórico do neoterm.)`
      : "";
    // Uma mensagem que traga o fecho da tag não fecha o bloco antes da hora.
    parts.push(`[${stamp(message.at, timeZone)}]\n${message.text.replaceAll("</person_messages>", "</ person_messages>")}${cut}`);
  }
  return parts.join("\n\n");
}

/**
 * O primeiro turno depois de uma compactação abre com este aviso, na mensagem do turno e não no prompt
 * de sistema: o agente segue mais o que lê na conversa (no Haiku, em 04/12/2026, o mesmo pedido só no
 * bloco não fez guardar a regra antiga). Uma vez por compactação: nos outros turnos, o bloco basta.
 */
export const AFTER_COMPACTION_NOTICE =
  "[Aviso do neoterm] Esta conversa foi compactada. O bloco <person_messages> do seu prompt de sistema traz tudo o que a pessoa escreveu até a compactação, palavra por palavra. Antes de seguir, guarde com remember as regras dela para valer daqui para frente que ainda não estão na sua memória.";

/**
 * As mensagens da pessoa nesta conversa até a última compactação do agente, e quando ela foi, ou
 * nada, se ele ainda não compactou aqui. Num grupo, cada agente tem a sessão dele, e vale a compactação dele; numa
 * conversa direta, todo aviso é do dono (os anteriores a 04/12/2026 não guardam o agente).
 */
export async function loadPersonThread(
  db: Database,
  where: { conversationId: string; agentId: string; group: boolean },
): Promise<(PersonThread & { compactedAt: Date }) | undefined> {
  const [boundary] = await db
    .select({ at: messages.createdAt })
    .from(messages)
    .where(
      and(
        eq(messages.conversationId, where.conversationId),
        eq(messages.author, "system"),
        sql`json_extract(${messages.meta}, '$.notice') = 'compacted'`,
        where.group ? eq(messages.agentId, where.agentId) : undefined,
      ),
    )
    .orderBy(desc(messages.createdAt))
    .limit(1);
  if (!boundary) return undefined;
  const said = await db
    .select({ at: messages.createdAt, text: messages.text })
    .from(messages)
    .where(and(eq(messages.conversationId, where.conversationId), eq(messages.author, "person"), lt(messages.createdAt, boundary.at)))
    .orderBy(asc(messages.createdAt));
  return said.length > 0 ? { ...selectPersonThread(said), compactedAt: boundary.at } : undefined;
}

/**
 * Nenhum turno do agente nesta conversa começou depois da compactação e terminou bem: este é o
 * primeiro (o turno de agora ainda está rodando, então não conta).
 */
export async function firstTurnSince(db: Database, where: { conversationId: string; agentId: string; since: Date }): Promise<boolean> {
  const [other] = await db
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        eq(runs.conversationId, where.conversationId),
        eq(runs.agentId, where.agentId),
        gt(runs.startedAt, where.since),
        eq(runs.status, "succeeded"),
      ),
    )
    .limit(1);
  return !other;
}

/** dd/mm/aaaa hh:mm no fuso da pessoa. */
function stamp(at: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("pt-BR", {
    timeZone,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((entry) => entry.type === type)?.value ?? "";
  return `${part("day")}/${part("month")}/${part("year")} ${part("hour")}:${part("minute")}`;
}
