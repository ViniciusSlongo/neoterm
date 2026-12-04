import { and, asc, eq, sql } from "drizzle-orm";
import type { Database } from "../db/client.ts";
import { agents, type MessageAuthor, messages } from "../db/schema.ts";
import { cutAt, stamp } from "./person-thread.ts";

/*
 * A BUSCA NO HISTÓRICO (search_history). Depois de uma compactação, o agente só tem o resumo; o
 * detalhe que o resumo cortou (o que a pessoa disse, o que ele respondeu, um aviso) continua no banco
 * do neoterm, palavra por palavra. A busca fica na conversa do turno: cada agente só vê as conversas
 * em que está, e num grupo ela é o grupo.
 */

export const HISTORY_LIMIT = 10;
export const HISTORY_MAX = 30;
/** Uma mensagem lida pelo id vem até aqui. */
export const HISTORY_MESSAGE_CHARS = 20_000;
/** O id curto que a busca mostra (o começo do uuid). */
const SHORT_ID = 8;
/** O trecho em volta da palavra achada. */
const SNIPPET = 300;

export type HistoryAuthor = "pessoa" | "agente" | "neoterm";
const AUTHORS: Record<HistoryAuthor, MessageAuthor> = { pessoa: "person", agente: "agent", neoterm: "system" };

type Row = { id: string; author: MessageAuthor; text: string; createdAt: Date; slug: string | null };

/** Sem maiúsculas nem acentos: "Decisão" e "decisao" são a mesma palavra. */
export const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

export async function searchHistory(
  db: Database,
  conversationId: string,
  search: { query: string; author?: HistoryAuthor; limit?: number },
  timeZone: string,
): Promise<string> {
  const words = fold(search.query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return "Diga o que procurar.";
  const limit = Math.min(Math.max(1, search.limit ?? HISTORY_LIMIT), HISTORY_MAX);
  const found = (await rows(db, conversationId, search.author)).filter((row) => {
    const text = fold(row.text);
    return words.every((word) => text.includes(word));
  });
  if (found.length === 0) return `Não achei nada com "${search.query}" nesta conversa.`;
  const shown = found.slice(-limit);
  const head =
    found.length > shown.length
      ? `Achei ${found.length} mensagens com "${search.query}"; aqui estão as ${shown.length} mais recentes, em ordem:`
      : `Achei ${found.length} ${found.length === 1 ? "mensagem" : "mensagens"} com "${search.query}", em ordem:`;
  const lines = shown.map((row) => `[${row.id.slice(0, SHORT_ID)}] ${stamp(row.createdAt, timeZone)} · ${who(row)}: ${snippet(row.text, words[0]!)}`);
  return [head, ...lines, "Para ler uma inteira, chame search_history com o id."].join("\n");
}

/** Uma mensagem inteira desta conversa, pelo id curto ou inteiro. */
export async function readHistoryMessage(db: Database, conversationId: string, id: string, timeZone: string): Promise<string> {
  const prefix = id.trim().replace(/^\[|\]$/g, "");
  if (prefix.length < SHORT_ID) return `Mande o id com pelo menos ${SHORT_ID} caracteres, como a busca mostra.`;
  const found = await rows(db, conversationId, undefined, prefix);
  if (found.length === 0) return `Não achei a mensagem ${prefix} nesta conversa.`;
  if (found.length > 1) return `Mais de uma mensagem começa com ${prefix}; mande mais caracteres do id.`;
  const row = found[0]!;
  const cut = row.text.length > HISTORY_MESSAGE_CHARS;
  const text = cut
    ? `${cutAt(row.text, HISTORY_MESSAGE_CHARS)}\n(… cortada aqui: a mensagem tem ${row.text.length.toLocaleString("pt-BR")} caracteres.)`
    : row.text;
  return `[${row.id.slice(0, SHORT_ID)}] ${stamp(row.createdAt, timeZone)} · ${who(row)}\n${text}`;
}

async function rows(db: Database, conversationId: string, author?: HistoryAuthor, idPrefix?: string): Promise<Row[]> {
  return db
    .select({ id: messages.id, author: messages.author, text: messages.text, createdAt: messages.createdAt, slug: agents.slug })
    .from(messages)
    .leftJoin(agents, eq(agents.id, messages.agentId))
    .where(
      and(
        eq(messages.conversationId, conversationId),
        author ? eq(messages.author, AUTHORS[author]) : undefined,
        // O começo do id, comparado direto: com LIKE, um % ou _ no que o agente mandou viraria curinga.
        idPrefix ? eq(sql`substr(${messages.id}, 1, ${idPrefix.length})`, idPrefix) : undefined,
      ),
    )
    .orderBy(asc(messages.createdAt));
}

function who(row: Row): string {
  if (row.author === "person") return "pessoa";
  if (row.author === "routine") return "rotina";
  if (row.author === "system") return "neoterm";
  return row.slug ?? "agente";
}

/** O trecho em volta da primeira palavra, numa linha. */
function snippet(text: string, word: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= SNIPPET) return flat;
  const at = Math.max(0, fold(flat).indexOf(word));
  const start = Math.max(0, Math.min(at - Math.floor(SNIPPET / 3), flat.length - SNIPPET));
  return `${start > 0 ? "…" : ""}${flat.slice(start, start + SNIPPET)}${start + SNIPPET < flat.length ? "…" : ""}`;
}
