import { resolve } from "node:path";
import { and, asc, count, desc, eq, gte, inArray, isNull, lte, notInArray, sql, type SQL } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { Database } from "../db/client.ts";
import { dayBounds, describeWhen } from "../routines/schedule.ts";
import { expectations, type FindingStatus, reviewFindings, reviewRounds, reviews } from "../db/schema.ts";
import { findingKey } from "./verdict.ts";

/*
 * O registro dos achados das revisões (Parte 4). Cada achado de cada revisão é um registro, pela chave
 * que o revisor deu (A1, A2...): a skill hw:revisao manda o achado aberto manter o id nas rodadas
 * seguintes e pôr os resolvidos em "anteriores", com o id da rodada passada.
 *
 * Quando uma rodada termina com veredito, os achados dele entram no mesmo lote que termina a rodada:
 * os de "achados" ficam abertos (os campos do veredito mais novo valem); os de "anteriores" dados como
 * resolvidos fecham como resolvidos; os que estavam abertos e não aparecem mais fecham como não
 * repetidos. Cada rodada entra uma vez só (a marca findingsRecorded vai no mesmo lote), e na ordem:
 * a próxima rodada de uma revisão só começa depois que esta terminou. As rodadas que terminaram
 * antes deste registro existir entram ao ligar (recordPending).
 *
 * A RECUSA DE UMA CHECAGEM TAMBÉM É UM ACHADO (src/review/checks.ts), com check_id: bloqueia, da regra
 * hw.testes.suite. Ela não está no veredito do revisor, então o veredito não a fecha; quem a fecha é a
 * próxima checagem que passa.
 */

type Round = typeof reviewRounds.$inferSelect;
type Finding = typeof reviewFindings.$inferSelect;

/** As escritas que levam os achados de uma rodada terminada para o registro (nenhuma, sem veredito). */
export function findingStatements(db: Database, round: Pick<Round, "reviewNumber" | "round" | "status" | "verdict" | "finishedAt">): BatchItem<"sqlite">[] {
  const verdict = round.verdict;
  if (round.status !== "done" || !verdict) return [];
  const at = round.finishedAt ?? new Date();
  // Os achados do revisor: as recusas das checagens ficam de fora.
  const ofReview = and(eq(reviewFindings.reviewNumber, round.reviewNumber), isNull(reviewFindings.checkId));
  const statements: BatchItem<"sqlite">[] = [];
  const kept = new Set<string>();
  for (const finding of verdict.achados) {
    if (!finding.id?.trim()) continue;
    const id = findingKey(finding.id);
    kept.add(id);
    const fields = {
      level: finding.nivel,
      angle: finding.angulo?.trim() || null,
      rule: finding.regra?.trim() || null,
      location: finding.local?.trim() || null,
      text: finding.achado,
      evidence: finding.evidencia ?? null,
      suggestion: finding.sugestao ?? null,
      status: "open" as const,
      lastRound: round.round,
      closedRound: null,
      closedAt: null,
    };
    statements.push(
      db
        .insert(reviewFindings)
        .values({ reviewNumber: round.reviewNumber, findingId: id, firstRound: round.round, foundAt: at, ...fields })
        .onConflictDoUpdate({ target: [reviewFindings.reviewNumber, reviewFindings.findingId], set: fields }),
    );
  }
  const previous = (verdict.anteriores ?? []).filter((entry) => entry.id?.trim());
  const resolved = previous.filter((entry) => entry.resolvido).map((entry) => findingKey(entry.id!)).filter((id) => !kept.has(id));
  // Em "anteriores" sem estar resolvido: continua aberto, como estava.
  for (const entry of previous.filter((candidate) => !candidate.resolvido)) kept.add(findingKey(entry.id!));
  if (resolved.length > 0) {
    statements.push(
      db
        .update(reviewFindings)
        .set({ status: "resolved", closedRound: round.round, closedAt: at })
        .where(and(ofReview, inArray(reviewFindings.findingId, resolved), eq(reviewFindings.status, "open"))),
    );
  }
  statements.push(
    db
      .update(reviewFindings)
      .set({ status: "dropped", closedRound: round.round, closedAt: at })
      .where(and(ofReview, eq(reviewFindings.status, "open"), kept.size > 0 ? notInArray(reviewFindings.findingId, [...kept]) : undefined)),
  );
  return statements;
}

/** O que ficou fora do registro numa rodada por não ter id: achados e entradas de "anteriores". */
export type Unkeyed = { review: number; round: number; findings: number; previous: number };

/**
 * Ao ligar: as rodadas que terminaram com veredito e ainda não foram para o registro (as de antes
 * dele existir, ou as de um motor que caiu entre terminar e registrar), na ordem de cada revisão.
 * Os vereditos de antes podem ter achados sem id, que ficam de fora: cada rodada assim deixa uma
 * linha no log do motor, e volta na lista.
 */
export async function recordPending(db: Database): Promise<Unkeyed[]> {
  const pending = await db
    .select()
    .from(reviewRounds)
    .where(and(eq(reviewRounds.status, "done"), eq(reviewRounds.findingsRecorded, false)))
    .orderBy(asc(reviewRounds.reviewNumber), asc(reviewRounds.round));
  const unkeyed: Unkeyed[] = [];
  for (const round of pending) {
    const mark = db
      .update(reviewRounds)
      .set({ findingsRecorded: true })
      .where(and(eq(reviewRounds.reviewNumber, round.reviewNumber), eq(reviewRounds.round, round.round), eq(reviewRounds.findingsRecorded, false)));
    await db.batch([mark, ...findingStatements(db, round)]);
    const missing = {
      review: round.reviewNumber,
      round: round.round,
      findings: (round.verdict?.achados ?? []).filter((finding) => !finding.id?.trim()).length,
      previous: (round.verdict?.anteriores ?? []).filter((entry) => !entry.id?.trim()).length,
    };
    if (missing.findings + missing.previous === 0) continue;
    unkeyed.push(missing);
    console.error(unkeyedText(missing));
  }
  return unkeyed;
}

/** "registro dos achados: revisão 3, rodada 1: 2 achados sem id ficaram fora do registro; 1 entrada de "anteriores" sem id ficou de fora" */
export function unkeyedText(missing: Unkeyed): string {
  const parts = [
    missing.findings === 1 ? "1 achado sem id ficou fora do registro" : missing.findings ? `${missing.findings} achados sem id ficaram fora do registro` : "",
    missing.previous === 1 ? '1 entrada de "anteriores" sem id ficou de fora' : missing.previous ? `${missing.previous} entradas de "anteriores" sem id ficaram de fora` : "",
  ].filter(Boolean);
  return `registro dos achados: revisão ${missing.review}, rodada ${missing.round}: ${parts.join("; ")}`;
}

/** Os achados de uma revisão: os abertos primeiro, depois na ordem dos ids (A2 antes de A10). */
export async function findingsOf(db: Database, reviewNumber: number): Promise<Finding[]> {
  return db
    .select()
    .from(reviewFindings)
    .where(eq(reviewFindings.reviewNumber, reviewNumber))
    .orderBy(sql`${reviewFindings.status} <> 'open'`, sql`length(${reviewFindings.findingId})`, asc(reviewFindings.findingId));
}

export type FindingFilters = {
  /** A pasta do projeto. */
  folder?: string;
  angle?: string;
  level?: "bloqueia" | "sugestao";
  /** O agente que pediu a revisão (o autor do código). */
  author?: string;
  /** Pela hora em que o achado apareceu, os dois limites inclusive. */
  since?: Date;
  until?: Date;
  limit?: number;
};

export type FindingRecord = Finding & { expectation: number; title: string; author: string; folder: string };

export type FindingQuery = { total: number; byLevel: Record<string, number>; byAngle: Record<string, number>; findings: FindingRecord[] };

export const FINDINGS_LIMIT = 50;
export const FINDINGS_MAX = 200;

/** Os achados que passam nos filtros, os mais recentes primeiro, com as contagens de todos eles. */
export async function queryFindings(db: Database, filters: FindingFilters): Promise<FindingQuery> {
  const where: SQL[] = [];
  if (filters.folder?.trim()) where.push(eq(reviews.folder, resolve(filters.folder.trim())));
  if (filters.angle?.trim()) where.push(eq(reviewFindings.angle, filters.angle.trim()));
  if (filters.level) where.push(eq(reviewFindings.level, filters.level));
  if (filters.author?.trim()) where.push(eq(reviews.agentSlug, filters.author.trim()));
  if (filters.since) where.push(gte(reviewFindings.foundAt, filters.since));
  if (filters.until) where.push(lte(reviewFindings.foundAt, filters.until));
  const condition = where.length > 0 ? and(...where) : undefined;
  const limit = Math.min(Math.max(filters.limit ?? FINDINGS_LIMIT, 1), FINDINGS_MAX);
  const rows = await db
    .select({ finding: reviewFindings, expectation: reviews.expectationNumber, title: expectations.title, author: reviews.agentSlug, folder: reviews.folder })
    .from(reviewFindings)
    .innerJoin(reviews, eq(reviews.number, reviewFindings.reviewNumber))
    .innerJoin(expectations, eq(expectations.number, reviews.expectationNumber))
    .where(condition)
    .orderBy(desc(reviewFindings.foundAt), desc(reviewFindings.reviewNumber), sql`length(${reviewFindings.findingId})`, asc(reviewFindings.findingId))
    .limit(limit);
  const tally = async (column: typeof reviewFindings.level | typeof reviewFindings.angle) => {
    const groups = await db
      .select({ key: column, value: count() })
      .from(reviewFindings)
      .innerJoin(reviews, eq(reviews.number, reviewFindings.reviewNumber))
      .where(condition)
      .groupBy(column);
    return Object.fromEntries(groups.map((group) => [group.key ?? "sem ângulo", group.value]));
  };
  const byLevel = await tally(reviewFindings.level);
  const byAngle = await tally(reviewFindings.angle);
  return {
    total: Object.values(byLevel).reduce((sum, value) => sum + value, 0),
    byLevel,
    byAngle,
    findings: rows.map((row) => ({ ...row.finding, expectation: row.expectation, title: row.title, author: row.author, folder: row.folder })),
  };
}

/** O começo e o fim de um dia AAAA-MM-DD no fuso; undefined se a data não existe. */
export function localDay(date: string, timeZone: string): { start: Date; end: Date } | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date.trim());
  if (!match) return undefined;
  const noon = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12));
  if (noon.toISOString().slice(0, 10) !== date.trim()) return undefined;
  const label = (at: Date) => new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
  // Meio-dia em UTC cai no mesmo dia na maioria dos fusos; nos extremos, um dia antes ou depois.
  for (const shift of [0, -1, 1]) {
    const bounds = dayBounds(new Date(noon.getTime() + shift * 24 * 3_600_000), timeZone);
    if (label(bounds.start) === date.trim()) return bounds;
  }
  return undefined;
}

/** O que a ferramenta list_findings responde: as contagens e um achado por bloco. */
export function describeFindings(result: FindingQuery, options: { timeZone: string; now: Date }): string {
  if (result.total === 0) return "Nenhum achado com esses filtros.";
  const levels = [
    result.byLevel.bloqueia ? `${result.byLevel.bloqueia} ${result.byLevel.bloqueia === 1 ? "bloqueia" : "bloqueiam"}` : "",
    result.byLevel.sugestao ? `${result.byLevel.sugestao} ${result.byLevel.sugestao === 1 ? "sugestão" : "sugestões"}` : "",
  ].filter(Boolean);
  const angles = Object.entries(result.byAngle)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([angle, value]) => `${angle} ${value}`);
  const lines = [`${result.total} ${result.total === 1 ? "achado" : "achados"}: ${levels.join(", ")}. Por ângulo: ${angles.join(", ")}.`];
  if (result.findings.length < result.total) {
    lines.push(result.findings.length === 1 ? "Mostrando o mais recente." : `Mostrando os ${result.findings.length} mais recentes.`);
  }
  for (const finding of result.findings) {
    const head = [`Revisão ${finding.reviewNumber}, ${finding.findingId}`, finding.level, finding.angle ?? "sem ângulo", ...(finding.rule ? [`regra ${finding.rule}`] : []), describeStatus(finding)];
    lines.push(
      "",
      `- ${head.join(" · ")}`,
      `  Expectativa ${finding.expectation}: ${finding.title} · autor ${finding.author} · projeto ${finding.folder} · apareceu ${describeWhen(finding.foundAt, options.timeZone, options.now)} (${finding.checkId ? "checagem antes da rodada" : "rodada"} ${finding.firstRound})`,
      ...(finding.location ? [`  Local: ${finding.location}`] : []),
      `  Achado: ${finding.text.replace(/\s+/g, " ").trim()}`,
    );
  }
  return lines.join("\n");
}

/**
 * O estado de um achado em palavras: "aberto", "resolvido na rodada 2", "não repetido na rodada 3". A
 * recusa de uma checagem: "resolvido: a checagem passou antes da rodada 2".
 */
export function describeStatus(finding: Pick<Finding, "status" | "closedRound" | "checkId">): string {
  const states: Record<FindingStatus, string> = { open: "aberto", resolved: "resolvido", dropped: "não repetido" };
  if (finding.status === "open") return states.open;
  if (finding.checkId && finding.status === "resolved") return `resolvido: a checagem passou antes da rodada ${finding.closedRound}`;
  return `${states[finding.status]} na rodada ${finding.closedRound}`;
}
