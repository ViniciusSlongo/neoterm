import { asc, desc, eq, sql } from "drizzle-orm";
import type { Database } from "../db/client.ts";
import { expectations, type FindingStatus, reviewRounds, reviews } from "../db/schema.ts";
import { getVersion } from "./expectations.ts";
import { findingsOf } from "./findings.ts";

/*
 * O log das revisões (Parte 4): todas as revisões, com a última rodada de cada uma, e o detalhe de uma.
 * É o que a tela de revisões da TUI mostra (GET /reviews e GET /reviews/<número>). As horas vão como
 * texto ISO, como no resto da API.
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
  /** O último movimento da última rodada: terminou, começou ou foi pedida. */
  at: string;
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
};

export type ReviewDetail = ReviewSummary & {
  /** A versão da expectativa que o último veredito conferiu (ou a da última rodada, sem veredito ainda). */
  version: number;
  /** A rodada do veredito de onde vêm o resultado e a evidência dos itens; null sem veredito. */
  verdictRound: number | null;
  items: ReviewItem[];
  rounds: ReviewRoundView[];
  findings: ReviewFindingView[];
};

type RoundRow = typeof reviewRounds.$inferSelect;

function stateOf(round: Pick<RoundRow, "status" | "verdictStatus">): RoundState {
  if (round.status === "done") return round.verdictStatus === "aprovado" ? "approved" : "changes";
  return round.status;
}

const iso = (date: Date | null) => (date ? date.toISOString() : null);

/**
 * As revisões, da atividade mais recente para a mais antiga, com a última rodada de cada uma: todas,
 * ou só as `limit` mais recentes.
 */
export async function listReviews(db: Database, limit?: number): Promise<ReviewSummary[]> {
  const activity = sql`coalesce(${reviewRounds.finishedAt}, ${reviewRounds.startedAt}, ${reviewRounds.createdAt})`;
  const rows = await db
    .select({ review: reviews, title: expectations.title, round: reviewRounds })
    .from(reviews)
    .innerJoin(expectations, eq(expectations.number, reviews.expectationNumber))
    .innerJoin(
      reviewRounds,
      sql`${reviewRounds.reviewNumber} = ${reviews.number} and ${reviewRounds.round} = (select max(last.round) from review_rounds last where last.review_number = ${reviews.number})`,
    )
    .orderBy(desc(activity), desc(reviews.number))
    // No SQLite, LIMIT -1 é sem limite.
    .limit(limit ?? -1);
  return rows.map((row) => summaryOf(row.review, row.title, row.round));
}

function summaryOf(review: typeof reviews.$inferSelect, title: string, round: RoundRow): ReviewSummary {
  return {
    number: review.number,
    expectation: review.expectationNumber,
    title,
    agent: review.agentSlug,
    folder: review.folder,
    round: round.round,
    state: stateOf(round),
    blockers: round.blockers,
    at: (round.finishedAt ?? round.startedAt ?? round.createdAt).toISOString(),
  };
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
  const last = rounds.at(-1);
  if (!last) return undefined;
  const judged = rounds.filter((round) => round.verdict).at(-1);
  const { version } = await getVersion(db, row.review.expectationNumber, (judged ?? last).expectationVersion);
  const results = new Map((judged?.verdict?.expectativa ?? []).map((entry) => [entry.id.trim().toUpperCase(), entry]));
  return {
    ...summaryOf(row.review, row.title, last),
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
    })),
  };
}
