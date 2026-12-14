import { asc, desc, eq, sql } from "drizzle-orm";
import type { Database } from "../db/client.ts";
import { expectations, type FindingStatus, type ReviewCheckStatus, reviewChecks, reviewRounds, reviews } from "../db/schema.ts";
import { checkLog } from "./checks.ts";
import { getVersion } from "./expectations.ts";
import { findingsOf } from "./findings.ts";

/*
 * O log das revisões (Parte 4): todas as revisões, com a última rodada de cada uma, e o detalhe de uma.
 * É o que a tela de revisões da TUI mostra (GET /reviews e GET /reviews/<número>). As horas vão como
 * texto ISO, como no resto da API.
 *
 * As checagens antes do revisor (src/review/checks.ts) vêm em campos próprios: `check` na lista e
 * `checks` no detalhe. Os campos de antes guardam os valores de antes, porque uma TUI aberta antes de
 * o motor reiniciar segue com o código antigo: `round` e `state` são os da última rodada, e, numa
 * revisão que ainda não teve rodada, os da rodada que a checagem guarda (na fila enquanto ela não
 * termina; falhou, se ela recusou).
 */

/** O estado de uma rodada: na fila, rodando, aprovada, com mudanças, ou terminou sem veredito. */
export type RoundState = "queued" | "running" | "approved" | "changes" | "failed";

export type ReviewSummary = {
  number: number;
  expectation: number;
  title: string;
  agent: string;
  folder: string;
  /** A última rodada. */
  round: number;
  state: RoundState;
  blockers: number | null;
  /** O último movimento da revisão (da última rodada ou da última checagem): terminou, começou ou foi pedida. */
  at: string;
  /** A última checagem, quando ela veio depois da última rodada e não abriu rodada: na fila, rodando ou recusada. */
  check?: ReviewCheckView;
};

export type ReviewCheckView = {
  id: number;
  /** A rodada que ela guarda: a que abre se passar. */
  round: number;
  commit: string;
  state: ReviewCheckStatus;
  exitCode: number | null;
  timedOut: boolean;
  error: string | null;
  /** A saída inteira. */
  log: string;
  requestedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
};

export type ReviewItem = { id: string; expected: string; pending: boolean; result: string | null; evidence: string | null };

export type ReviewRoundView = {
  round: number;
  commit: string;
  base: string;
  state: RoundState;
  blockers: number | null;
  error: string | null;
  requestedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
};

export type ReviewFindingView = {
  id: string;
  level: string;
  angle: string | null;
  rule: string | null;
  location: string | null;
  text: string;
  evidence: string | null;
  suggestion: string | null;
  status: FindingStatus;
  firstRound: number;
  lastRound: number;
  closedRound: number | null;
  /** A recusa de uma checagem (o número dela), e não um achado do revisor. Opcional: um motor de antes não manda. */
  check?: number | null;
};

export type ReviewDetail = ReviewSummary & {
  /** A versão da expectativa que o último veredito conferiu (ou a da última rodada, sem veredito ainda). */
  version: number;
  /** A rodada do veredito de onde vêm o resultado e a evidência dos itens; null sem veredito. */
  verdictRound: number | null;
  items: ReviewItem[];
  rounds: ReviewRoundView[];
  /** As checagens, da primeira à última. Opcional: um motor de antes (a TUI nova, antes do restart) não manda. */
  checks?: ReviewCheckView[];
  findings: ReviewFindingView[];
};

type RoundRow = typeof reviewRounds.$inferSelect;
type CheckRow = typeof reviewChecks.$inferSelect;

function stateOf(round: Pick<RoundRow, "status" | "verdictStatus">): RoundState {
  if (round.status === "done") return round.verdictStatus === "aprovado" ? "approved" : "changes";
  return round.status;
}

const iso = (date: Date | null) => (date ? date.toISOString() : null);

const lastMove = (row: { finishedAt: Date | null; startedAt: Date | null; createdAt: Date }) => row.finishedAt ?? row.startedAt ?? row.createdAt;

function checkView(check: CheckRow): ReviewCheckView {
  return {
    id: check.id,
    round: check.round,
    commit: check.commit,
    state: check.status,
    exitCode: check.exitCode,
    timedOut: check.timedOut,
    error: check.error,
    log: checkLog(check.id),
    requestedAt: check.createdAt.toISOString(),
    startedAt: iso(check.startedAt),
    finishedAt: iso(check.finishedAt),
  };
}

/**
 * As revisões, da atividade mais recente para a mais antiga, com a última rodada e a última checagem
 * de cada uma: todas, ou só as `limit` mais recentes. Uma revisão aparece desde o pedido, mesmo sem
 * rodada ainda (com a checagem na frente).
 */
export async function listReviews(db: Database, limit?: number): Promise<ReviewSummary[]> {
  const roundMove = sql`coalesce(${reviewRounds.finishedAt}, ${reviewRounds.startedAt}, ${reviewRounds.createdAt}, 0)`;
  const checkMove = sql`coalesce(${reviewChecks.finishedAt}, ${reviewChecks.startedAt}, ${reviewChecks.createdAt}, 0)`;
  const rows = await db
    .select({ review: reviews, title: expectations.title, round: reviewRounds, check: reviewChecks })
    .from(reviews)
    .innerJoin(expectations, eq(expectations.number, reviews.expectationNumber))
    .leftJoin(
      reviewRounds,
      sql`${reviewRounds.reviewNumber} = ${reviews.number} and ${reviewRounds.round} = (select max(last.round) from review_rounds last where last.review_number = ${reviews.number})`,
    )
    .leftJoin(reviewChecks, sql`${reviewChecks.id} = (select max(last.id) from review_checks last where last.review_number = ${reviews.number})`)
    .where(sql`${reviewRounds.round} is not null or ${reviewChecks.id} is not null`)
    .orderBy(desc(sql`max(${roundMove}, ${checkMove})`), desc(reviews.number))
    // No SQLite, LIMIT -1 é sem limite.
    .limit(limit ?? -1);
  return rows.map((row) => summaryOf(row.review, row.title, row.round, row.check));
}

/** O resumo de uma revisão que tem ao menos uma rodada ou uma checagem. */
function summaryOf(review: typeof reviews.$inferSelect, title: string, round: RoundRow | null, check: CheckRow | null): ReviewSummary {
  // A checagem aparece quando é o último movimento e não abriu rodada.
  const current = check && check.status !== "passed" && (!round || check.createdAt > round.createdAt) ? check : null;
  const moves = [round, check].filter((row) => row !== null).map((row) => lastMove(row).getTime());
  const common = {
    number: review.number,
    expectation: review.expectationNumber,
    title,
    agent: review.agentSlug,
    folder: review.folder,
    at: new Date(Math.max(...moves)).toISOString(),
    ...(current ? { check: checkView(current) } : {}),
  };
  if (round) return { ...common, round: round.round, state: stateOf(round), blockers: round.blockers };
  const pending = check!.status === "queued" || check!.status === "running";
  return { ...common, round: check!.round, state: pending ? "queued" : "failed", blockers: null };
}

/** Uma revisão inteira: a expectativa item por item com o último veredito, as rodadas e os achados. */
export async function reviewDetail(db: Database, number: number): Promise<ReviewDetail | undefined> {
  const [row] = await db
    .select({ review: reviews, title: expectations.title })
    .from(reviews)
    .innerJoin(expectations, eq(expectations.number, reviews.expectationNumber))
    .where(eq(reviews.number, number));
  if (!row) return undefined;
  const rounds = await db.select().from(reviewRounds).where(eq(reviewRounds.reviewNumber, number)).orderBy(asc(reviewRounds.round));
  const checks = await db.select().from(reviewChecks).where(eq(reviewChecks.reviewNumber, number)).orderBy(asc(reviewChecks.id));
  const last = rounds.at(-1);
  const lastCheck = checks.at(-1);
  const newest = last ?? lastCheck;
  if (!newest) return undefined;
  const judged = rounds.filter((round) => round.verdict).at(-1);
  const { version } = await getVersion(db, row.review.expectationNumber, (judged ?? newest).expectationVersion);
  const results = new Map((judged?.verdict?.expectativa ?? []).map((entry) => [entry.id.trim().toUpperCase(), entry]));
  return {
    ...summaryOf(row.review, row.title, last ?? null, lastCheck ?? null),
    version: version.version,
    verdictRound: judged?.round ?? null,
    items: version.items.map((item) => {
      const result = results.get(item.id.toUpperCase());
      return { id: item.id, expected: item.expected, pending: item.pending, result: result?.resultado ?? null, evidence: result?.evidencia ?? null };
    }),
    rounds: rounds.map((round) => ({
      round: round.round,
      commit: round.commit,
      base: round.base,
      state: stateOf(round),
      blockers: round.blockers,
      error: round.error,
      requestedAt: round.createdAt.toISOString(),
      startedAt: iso(round.startedAt),
      finishedAt: iso(round.finishedAt),
    })),
    checks: checks.map(checkView),
    findings: (await findingsOf(db, number)).map((finding) => ({
      id: finding.findingId,
      level: finding.level,
      angle: finding.angle,
      rule: finding.rule,
      location: finding.location,
      text: finding.text,
      evidence: finding.evidence,
      suggestion: finding.suggestion,
      status: finding.status,
      firstRound: finding.firstRound,
      lastRound: finding.lastRound,
      closedRound: finding.closedRound,
      check: finding.checkId,
    })),
  };
}
