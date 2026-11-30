import { createHash } from "node:crypto";
import { and, asc, count, eq, gt, inArray, lt, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { Database } from "../db/client.ts";
import { type ConsultStatus, consults } from "../db/schema.ts";

/*
 * A fila das consultas entre agentes, no banco: a única fonte de verdade sobre o que está esperando,
 * rodando e devendo entrega. O que anda com ela (src/agents/ask.ts) só guarda em memória o que um
 * reinício pode perder sem problema: quem está despachando e quem espera na chamada.
 *
 * DOIS CICLOS NA MESMA LINHA. `status` é o da pergunta (queued, running e como terminou);
 * `delivery` é o da resposta (none, owed, done). A obrigação de entregar nasce no mesmo UPDATE que
 * termina a consulta: se a chamada de quem perguntou ainda espera (`awaiting`), a resposta volta
 * nela; senão fica devida, e uma queda do motor não a perde.
 *
 * TRANSIÇÕES CONDICIONAIS. Cada uma só vale a partir do estado esperado (`where status = ...`), então
 * rodar duas vezes, ou duas partes disputarem a mesma linha, não duplica nada: quem chega depois
 * acha 0 linhas e segue.
 */

export type Consult = typeof consults.$inferSelect;

/** Perguntas esperando resposta (na fila ou rodando) por agente: contra um agente em laço gastando o plano. */
export const CONSULT_MAX_PENDING = 5;

/** Quanto uma pergunta espera na fila antes de voltar para quem perguntou, sem ter sido entregue. */
export const CONSULT_QUEUE_HOURS = 24;

const PENDING: ConsultStatus[] = ["queued", "running"];

export function questionHash(question: string): string {
  return createHash("sha256").update(question.trim()).digest("hex");
}

/** Põe a pergunta na fila. undefined: a mesma pergunta já espera (o índice único das pendentes). */
export async function enqueueConsult(
  db: Database,
  input: {
    from: { id: string; slug: string };
    to: { id: string; slug: string };
    conversationId: string;
    question: string;
    readOnly: boolean;
    /** A chamada vai esperar a resposta (o consultado estava livre). */
    awaiting: boolean;
  },
): Promise<Consult | undefined> {
  const [row] = await db
    .insert(consults)
    .values({
      fromAgentId: input.from.id,
      fromSlug: input.from.slug,
      toAgentId: input.to.id,
      toSlug: input.to.slug,
      conversationId: input.conversationId,
      readOnly: input.readOnly,
      question: input.question,
      questionHash: questionHash(input.question),
      awaiting: input.awaiting,
    })
    .onConflictDoNothing()
    .returning();
  return row;
}

/**
 * A mesma pergunta, de quem perguntou ao mesmo agente e da mesma conversa, se ainda espera. Feita de
 * outra conversa (a direta e um grupo), é outra consulta: a resposta vai para onde foi perguntada.
 */
export async function pendingTwin(
  db: Database,
  input: { fromAgentId: string; toAgentId: string; conversationId: string; question: string },
): Promise<Consult | undefined> {
  const [row] = await db
    .select()
    .from(consults)
    .where(
      and(
        eq(consults.fromAgentId, input.fromAgentId),
        eq(consults.toAgentId, input.toAgentId),
        eq(consults.conversationId, input.conversationId),
        eq(consults.questionHash, questionHash(input.question)),
        inArray(consults.status, PENDING),
      ),
    )
    .limit(1);
  return row;
}

/** Quantas perguntas de um agente esperam resposta. */
export async function pendingFrom(db: Database, fromAgentId: string): Promise<number> {
  const [row] = await db
    .select({ value: count() })
    .from(consults)
    .where(and(eq(consults.fromAgentId, fromAgentId), inArray(consults.status, PENDING)));
  return row?.value ?? 0;
}

/** Quantas perguntas a um agente esperam (na fila ou rodando); antes de `before`, se dado. */
export async function pendingTo(db: Database, toAgentId: string, before?: Date): Promise<number> {
  const [row] = await db
    .select({ value: count() })
    .from(consults)
    .where(and(eq(consults.toAgentId, toAgentId), inArray(consults.status, PENDING), before ? lt(consults.createdAt, before) : undefined));
  return row?.value ?? 0;
}

/** A primeira da fila de um agente, por ordem de chegada. */
export async function headOf(db: Database, toAgentId: string): Promise<Consult | undefined> {
  const [row] = await db
    .select()
    .from(consults)
    .where(and(eq(consults.toAgentId, toAgentId), eq(consults.status, "queued")))
    .orderBy(asc(consults.createdAt))
    .limit(1);
  return row;
}

/** Os agentes com perguntas na fila. */
export async function queuedTargets(db: Database): Promise<string[]> {
  const rows = await db.selectDistinct({ id: consults.toAgentId }).from(consults).where(eq(consults.status, "queued"));
  return rows.map((row) => row.id);
}

export async function consultById(db: Database, id: string): Promise<Consult | undefined> {
  const [row] = await db.select().from(consults).where(eq(consults.id, id)).limit(1);
  return row;
}

/** Na fila → rodando. undefined: outra parte já pegou ou cancelou. */
export async function claimConsult(db: Database, id: string, now: Date): Promise<Consult | undefined> {
  const [row] = await db
    .update(consults)
    .set({ status: "running", startedAt: now })
    .where(and(eq(consults.id, id), eq(consults.status, "queued")))
    .returning();
  return row;
}

/** Grava a pergunta na conversa do consultado junto com a marca de que ela já foi gravada. */
export function markQuestionWritten(db: Database, id: string, messageId: string): BatchItem<"sqlite"> {
  return db.update(consults).set({ questionMessageId: messageId }).where(eq(consults.id, id));
}

/**
 * Termina a consulta e, no mesmo UPDATE, decide a entrega: voltou na chamada (quem perguntou ainda
 * espera) ou fica devida. undefined: ela já tinha terminado.
 */
export async function finishConsult(
  db: Database,
  id: string,
  result: { status: "answered" | "failed" | "cancelled"; answer?: string; error?: string; runId?: string },
  now: Date,
): Promise<Consult | undefined> {
  const [row] = await db
    .update(consults)
    .set({
      status: result.status,
      answer: result.answer ?? null,
      error: result.error ?? null,
      ...(result.runId ? { runId: result.runId } : {}),
      finishedAt: now,
      // Cancelada não tem o que entregar: quem perguntou saiu de cena.
      delivery: result.status === "cancelled" ? "done" : sql`case when ${consults.awaiting} then 'done' else 'owed' end`,
    })
    .where(and(eq(consults.id, id), eq(consults.status, "running")))
    .returning();
  return row;
}

/**
 * O consultado foi pausado entre a fila e a vez dele: volta para a fila, na mesma posição, e espera
 * ele voltar. A chamada que esperava a resposta deixa de esperar: a resposta será entregue depois.
 */
export async function requeueConsult(db: Database, id: string): Promise<Consult | undefined> {
  const [row] = await db
    .update(consults)
    .set({ status: "queued", startedAt: null, awaiting: false })
    .where(and(eq(consults.id, id), eq(consults.status, "running")))
    .returning();
  return row;
}

/** As que estão na fila desde antes de `cutoff`. */
export async function staleQueued(db: Database, cutoff: Date): Promise<Consult[]> {
  return db
    .select()
    .from(consults)
    .where(and(eq(consults.status, "queued"), lt(consults.createdAt, cutoff)))
    .orderBy(asc(consults.createdAt));
}

/** Passou do prazo na fila: sai dela, e o aviso fica devido a quem perguntou. */
export async function expireConsult(db: Database, id: string, error: string, now: Date): Promise<Consult | undefined> {
  const [row] = await db
    .update(consults)
    .set({ status: "expired", error, finishedAt: now, awaiting: false, delivery: "owed" })
    .where(and(eq(consults.id, id), eq(consults.status, "queued")))
    .returning();
  return row;
}

/**
 * O limite foi da conta do Claude de antes da troca: volta para a fila sem esperar, para rodar de novo
 * já, na conta em uso. Quem perguntou continua esperando como estava (awaiting não muda).
 */
export async function retryConsult(db: Database, id: string, runId?: string): Promise<Consult | undefined> {
  const [row] = await db
    .update(consults)
    .set({ status: "queued", notBefore: null, ...(runId ? { runId } : {}) })
    .where(and(eq(consults.id, id), eq(consults.status, "running")))
    .returning();
  return row;
}

/** A conta do Claude mudou: as perguntas adiadas pelo limite do plano da conta anterior voltam a valer já. */
export async function releaseDeferred(db: Database, now: Date): Promise<void> {
  await db.update(consults).set({ notBefore: null }).where(and(eq(consults.status, "queued"), gt(consults.notBefore, now)));
}

/** Parou no limite do plano: volta para a fila até `until`, na mesma posição. */
export async function deferConsult(db: Database, id: string, until: Date, runId?: string): Promise<Consult | undefined> {
  const [row] = await db
    .update(consults)
    .set({ status: "queued", notBefore: until, awaiting: false, ...(runId ? { runId } : {}) })
    .where(and(eq(consults.id, id), eq(consults.status, "running")))
    .returning();
  return row;
}

/**
 * A espera da chamada acabou sem resposta: a partir daqui ela é entregue depois. false se a consulta
 * terminou antes (a resposta volta na chamada).
 */
export async function stopAwaiting(db: Database, id: string): Promise<boolean> {
  const rows = await db
    .update(consults)
    .set({ awaiting: false })
    .where(and(eq(consults.id, id), eq(consults.awaiting, true), inArray(consults.status, PENDING)))
    .returning({ id: consults.id });
  return rows.length > 0;
}

/** A entrega aconteceu (ou não tem a quem ir). Para ir no mesmo lote da nota. */
export function markDelivered(db: Database, id: string): BatchItem<"sqlite"> {
  return db.update(consults).set({ delivery: "done" }).where(and(eq(consults.id, id), eq(consults.delivery, "owed")));
}

/** As entregas devidas, da mais antiga para a mais nova. */
export async function owedConsults(db: Database): Promise<Consult[]> {
  return db.select().from(consults).where(eq(consults.delivery, "owed")).orderBy(asc(consults.createdAt));
}

/**
 * Ao ligar: a que estava rodando foi interrompida e não roda de novo sozinha. A nota de interrompida
 * é devida só a quem já tinha ouvido que a resposta viria. Quem ainda esperava na chamada parou junto
 * (o turno dele morreu com o motor): a consulta dele é cancelada, mesmo a que nem tinha começado,
 * para não acordá-lo continuando um turno interrompido.
 */
export async function interruptRunning(db: Database, now: Date): Promise<void> {
  await db.batch([
    db
      .update(consults)
      .set({
        status: "interrupted",
        error: "o neoterm reiniciou no meio da resposta",
        finishedAt: now,
        delivery: sql`case when ${consults.awaiting} then 'done' else 'owed' end`,
        awaiting: false,
      })
      .where(eq(consults.status, "running")),
    db
      .update(consults)
      .set({ status: "cancelled", error: "o neoterm reiniciou com quem perguntou esperando na chamada", finishedAt: now, delivery: "done", awaiting: false })
      .where(and(eq(consults.status, "queued"), eq(consults.awaiting, true))),
  ]);
}
