import { isAbsolute, resolve } from "node:path";
import { desc, eq, sql } from "drizzle-orm";
import type { Database } from "../db/client.ts";
import { expectations, expectationVersions } from "../db/schema.ts";
import { describeIds, type ExpectationItem, parseExpectation } from "./expectation-text.ts";

/*
 * O registro da expectativa de cada tarefa: o contrato que o revisor confere (Parte 1 da ferramenta
 * de revisão). O agente registra o texto da skill hw:expectativa e recebe um número.
 *
 * TRAVADO. Uma versão gravada não muda: não há como editar nem apagar por aqui. Mudar a expectativa é
 * gravar a versão seguinte, dizendo o que mudou, por quê e quem pediu, e só quem a registrou faz
 * isso (o pedido da pessoa ou do revisor vai em "quem pediu"). O revisor usa a versão registrada, e
 * o histórico mostra se ela mudou com motivo.
 *
 * Os itens (E1, E2…) são lidos do texto uma vez, quando a versão é gravada, e guardados com ela: a
 * leitura do texto pode mudar depois sem mudar o que uma versão antiga dizia.
 */

export class ExpectationRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExpectationRefused";
  }
}

export type Expectation = typeof expectations.$inferSelect;
export type ExpectationVersion = typeof expectationVersions.$inferSelect;

/** Registra uma expectativa nova, na versão 1. */
export async function registerExpectation(
  db: Database,
  input: { agent: { id: string; slug: string }; title: string; folder: string; text: string },
): Promise<{ expectation: Expectation; version: ExpectationVersion }> {
  const title = input.title.trim();
  if (!title) throw new ExpectationRefused("diga o título da tarefa");
  const folder = normalizeFolder(input.folder);
  const items = readItems(input.text);
  // A cabeça e a versão 1 juntas, numa transação: o número é o que o banco acabou de dar.
  const [[expectation], [version]] = await db.batch([
    db.insert(expectations).values({ title, folder, agentId: input.agent.id, agentSlug: input.agent.slug }).returning(),
    db
      .insert(expectationVersions)
      .values({ number: sql`last_insert_rowid()`, version: 1, text: input.text.trim(), items })
      .returning(),
  ]);
  if (!expectation || !version) throw new Error("não consegui registrar a expectativa");
  return { expectation, version };
}

/** Grava a versão seguinte, com o que mudou, por quê e quem pediu. */
export async function reviseExpectation(
  db: Database,
  input: { agentId: string; number: number; text: string; what: string; why: string; by: string },
): Promise<{ expectation: Expectation; version: ExpectationVersion; removed: string[] }> {
  const { expectation, current } = await currentOf(db, input.number);
  if (expectation.agentId !== input.agentId) {
    throw new ExpectationRefused(
      `só ${expectation.agentSlug}, que registrou a expectativa ${expectation.number}, grava uma versão nova; peça a ele (o pedido vai em "quem pediu")`,
    );
  }
  const change = { what: input.what.trim(), why: input.why.trim(), by: input.by.trim() };
  const missing = [!change.what && "o que mudou", !change.why && "por quê", !change.by && "quem pediu"].filter(Boolean);
  if (missing.length > 0) throw new ExpectationRefused(`toda mudança diz o que mudou, por quê e quem pediu; faltou ${missing.join(", ")}`);
  if (sameText(input.text, current.text)) throw new ExpectationRefused(`a expectativa ${expectation.number} já está com esse texto (versão ${current.version})`);
  const items = readItems(input.text);
  const [version] = await db
    .insert(expectationVersions)
    .values({
      number: expectation.number,
      // A versão seguinte à que foi lida: se outra mudança gravou antes, a chave (número, versão) recusa.
      version: current.version + 1,
      text: input.text.trim(),
      items,
      changeWhat: change.what,
      changeWhy: change.why,
      changeBy: change.by,
    })
    .returning()
    .catch((error: unknown) => {
      // Duas mudanças ao mesmo tempo: a chave (número, versão) deixa passar uma.
      // O driver embrulha o erro do SQLite: a causa diz que a chave já existe.
      if (/UNIQUE constraint failed/i.test(String((error as { cause?: unknown }).cause ?? error))) throw new ExpectationRefused(`a expectativa ${expectation.number} mudou enquanto você escrevia; leia com get_expectation e refaça`);
      throw error;
    });
  if (!version) throw new Error("não consegui gravar a versão nova");
  const kept = new Set(items.map((item) => item.id));
  return { expectation, version, removed: current.items.map((item) => item.id).filter((id) => !kept.has(id)) };
}

/** A expectativa e todas as versões, da primeira à atual. */
export async function getExpectation(db: Database, number: number): Promise<{ expectation: Expectation; versions: ExpectationVersion[] }> {
  const [expectation] = await db.select().from(expectations).where(eq(expectations.number, number));
  if (!expectation) throw new ExpectationRefused(`não existe expectativa ${number}`);
  const versions = await db.select().from(expectationVersions).where(eq(expectationVersions.number, number)).orderBy(expectationVersions.version);
  return { expectation, versions };
}

/** Uma versão; sem dizer qual, a atual. É por aqui que a revisão pega a versão que vai conferir. */
export async function getVersion(db: Database, number: number, version?: number): Promise<{ expectation: Expectation; version: ExpectationVersion }> {
  const { expectation, versions } = await getExpectation(db, number);
  const found = version === undefined ? versions.at(-1) : versions.find((entry) => entry.version === version);
  if (!found) throw new ExpectationRefused(`a expectativa ${number} tem ${versions.length} ${versions.length === 1 ? "versão" : "versões"}`);
  return { expectation, version: found };
}

/** As mais recentes, de um projeto se dito, com a versão atual de cada uma. */
export async function listExpectations(
  db: Database,
  options: { folder?: string; limit?: number } = {},
): Promise<(Expectation & { versions: number; items: number; pending: number })[]> {
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
  const heads = await db
    .select()
    .from(expectations)
    .where(options.folder ? eq(expectations.folder, normalizeFolder(options.folder)) : undefined)
    .orderBy(desc(expectations.createdAt), desc(expectations.number))
    .limit(limit);
  return Promise.all(
    heads.map(async (head) => {
      const [current] = await db
        .select()
        .from(expectationVersions)
        .where(eq(expectationVersions.number, head.number))
        .orderBy(desc(expectationVersions.version))
        .limit(1);
      const items = current?.items ?? [];
      return { ...head, versions: current?.version ?? 0, items: items.length, pending: items.filter((item) => item.pending).length };
    }),
  );
}

/** "versão 2, itens E1 a E9 (1 pendente: E3)": para as respostas. */
export function describeVersion(version: ExpectationVersion): string {
  const pending = version.items.filter((item) => item.pending).map((item) => item.id);
  const ids = describeIds(version.items.map((item) => item.id));
  return `versão ${version.version}, ${version.items.length === 1 ? "item" : "itens"} ${ids}${pending.length ? ` (${pending.length} ${pending.length === 1 ? "pendente" : "pendentes"}: ${describeIds(pending)})` : ""}`;
}

async function currentOf(db: Database, number: number): Promise<{ expectation: Expectation; current: ExpectationVersion }> {
  const { expectation, version } = await getVersion(db, number);
  return { expectation, current: version };
}

function readItems(text: string): ExpectationItem[] {
  const parsed = parseExpectation(text);
  if (!parsed.ok) {
    throw new ExpectationRefused(
      `o texto não está no formato da skill hw:expectativa: ${parsed.problems.join("; ")}. Conserte e mande de novo; nada foi gravado`,
    );
  }
  return parsed.value.items;
}

function normalizeFolder(folder: string): string {
  const trimmed = folder.trim();
  if (!trimmed || !isAbsolute(trimmed)) throw new ExpectationRefused("diga a pasta do projeto, um caminho absoluto");
  return resolve(trimmed);
}

function sameText(a: string, b: string): boolean {
  const clean = (text: string) => text.replace(/\r\n?/g, "\n").split("\n").map((line) => line.trimEnd()).join("\n").trim();
  return clean(a) === clean(b);
}
