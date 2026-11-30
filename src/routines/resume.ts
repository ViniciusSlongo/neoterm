import { and, count, eq, gt, gte, inArray, ne } from "drizzle-orm";
import { type LimitReached, switchedSince } from "../accounts.ts";
import { readSettings } from "../config.ts";
import type { Core } from "../core.ts";
import { errorMessage } from "../db/client.ts";
import { followups, messages } from "../db/schema.ts";
import { type PlanUsage, planLimitRetryAt } from "../runner/claude.ts";
import type { TurnSettled, TurnSpec } from "../runner/turn.ts";
import { describeWhen } from "./schedule.ts";
import { getRoutine } from "./store.ts";

/*
 * Retomar depois do limite do plano. Quando o plano do Claude chega ao limite, o turno termina no
 * aviso "You've hit your 5-hour limit · resets 11:30pm (…)". O Claude Code guarda na sessão o pedido
 * que parou: retomá-la com um "continue" basta, como a pessoa faria escrevendo "pode continuar".
 *
 * A RETOMADA É UM RETORNO DO NEOTERM. Fica na tabela dos retornos (kind = plan_limit), com a hora da
 * renovação: o relógio de 30 s a dispara (src/routines/runner.ts, fireFollowup), o painel a mostra,
 * e pausado, excluído e reinício já têm regra ali.
 *
 * POR SESSÃO. Sessão é o agente numa conversa (a direta, ou a de um grupo): é o que o Claude Code
 * retoma. Uma retomada esperando por sessão; outra falha na mesma sessão só se junta a ela. Os
 * turnos de um agente rodam um de cada vez (a fila do agente), então duas falhas da mesma sessão não
 * chegam aqui ao mesmo tempo.
 *
 * QUEM FICA DE FORA:
 * - A consulta entre agentes, que volta para a fila dela (src/agents/consults.ts).
 * - A rotina cujo próximo horário vem antes da renovação (ou que foi desligada): horários perdidos
 *   são pulados, não repetidos (src/routines/scheduler.ts). O próximo horário faz o trabalho.
 * - Mais que RESUMES_PER_DAY retomadas da mesma sessão em 24 h: o neoterm para de tentar, para um
 *   limite que não renova quando ele achava não virar um laço.
 *
 * Se a pessoa retoma a conversa antes (um turno dela termina bem depois da renovação), a retomada
 * que sobrou é cancelada: a sessão já andou, com o pedido que tinha parado junto. Vale também para a
 * que o relógio já pegou e espera a vez do agente atrás do turno da pessoa: ela confere, com a vez na
 * mão, se ainda vale (fireFollowup). Uma retomada não pode estar rodando nessa hora, porque o turno
 * da pessoa é que tem a vez do agente.
 */

export const RESUMES_PER_DAY = 3;

const REASON = "retomar o turno que parou no limite do plano";

/** O que a retomada diz ao agente, na conversa direta e num grupo. */
export const RESUME_PROMPT =
  "[Pode continuar]\nO seu último turno nesta conversa parou no limite do plano do Claude antes de terminar. Continue de onde parou e diga para a pessoa o que fez. Se não faltava nada, diga só isso, numa linha.";
export const RESUME_CALL =
  "[Pode continuar]\nO seu último turno neste grupo parou no limite do plano do Claude antes de terminar. Continue de onde parou e responda no grupo. Se não faltava nada, diga só isso, numa linha.";

export type ResumeVerdict =
  /** Agenda a retomada e avisa na conversa. */
  | "schedule"
  /** Já há uma retomada esperando esta sessão: só junta o "só avisa". */
  | "merge"
  /** Turno de rotina: o próximo horário dela vem antes da renovação, ou ela foi desligada. */
  | "routine_next"
  /** RESUMES_PER_DAY retomadas desta sessão em 24 h: para de agendar. */
  | "exhausted";

/** A regra, sem banco. */
export function decideResume(input: {
  resumeAt: Date;
  /** Há uma retomada esperando esta sessão. */
  waiting: boolean;
  /** Retomadas desta sessão nas últimas 24 h (sem as canceladas). */
  recent: number;
  /** Num turno de rotina: o próximo horário dela (null se foi desligada ou apagada). Fora de rotina, ausente. */
  routineNext?: Date | null;
}): ResumeVerdict {
  if (input.routineNext !== undefined && (input.routineNext === null || input.routineNext <= input.resumeAt)) return "routine_next";
  if (input.waiting) return "merge";
  if (input.recent >= RESUMES_PER_DAY) return "exhausted";
  return "schedule";
}

export class PlanLimitResumes {
  readonly #core: Core;
  readonly #usage: () => PlanUsage | null;
  readonly #onLimit: LimitReached;
  readonly #wake: () => void;

  /**
   * `onLimit`: um turno bateu no limite numa conta; o motor pode trocar de conta antes da decisão.
   * `wake`: pede uma passada do agendador, para uma retomada marcada para agora rodar já.
   */
  constructor(core: Core, usage: () => PlanUsage | null = () => null, onLimit: LimitReached = async () => {}, wake: () => void = () => {}) {
    this.#core = core;
    this.#usage = usage;
    this.#onLimit = onLimit;
    this.#wake = wake;
  }

  /** Depois de todo turno (src/runner/turn.ts). Nunca lança: um erro aqui não pode esconder o do turno. */
  async settled(spec: TurnSpec, result: TurnSettled): Promise<void> {
    try {
      if (result.ok) await this.#clear(spec);
      else await this.#park(spec, result.error, result.account);
    } catch (error) {
      console.error(`retomada de ${spec.agent.slug}: ${errorMessage(error)}`);
    }
  }

  /**
   * O turno parou no limite: agenda a retomada da sessão para depois da renovação. Se a pessoa trocou
   * de conta do Claude enquanto ele rodava, o limite foi da conta antiga: a retomada é para já, na conta
   * em uso.
   */
  async #park(spec: TurnSpec, error: string, account?: string): Promise<void> {
    const { db, bus, now } = this.#core;
    // A consulta volta para a fila dela.
    if (spec.trigger === "agent" || spec.depth === 1) return;
    const at = now();
    const renewal = planLimitRetryAt(error, at, this.#usage());
    if (!renewal) return;
    await this.#onLimit(account, renewal);
    const switched = await switchedSince(account);
    const resumeAt = switched ? at : renewal;
    const session = this.#session(spec);
    const [waiting] = await db
      .select()
      .from(followups)
      .where(and(session, eq(followups.status, "scheduled")))
      .limit(1);
    const [recent] = await db
      .select({ value: count() })
      .from(followups)
      .where(and(session, ne(followups.status, "cancelled"), gte(followups.createdAt, new Date(at.getTime() - 86_400_000))));
    let routineNext: Date | null | undefined;
    if (spec.routineId) {
      const routine = await getRoutine(db, spec.routineId);
      routineNext = routine?.enabled ? routine.nextRunAt : null;
    }
    const verdict = decideResume({ resumeAt, waiting: waiting !== undefined, recent: recent?.value ?? 0, ...(spec.routineId ? { routineNext } : {}) });
    if (verdict === "merge" && waiting?.readOnly && !spec.readOnly) {
      // Só avisa se tudo o que vai ser retomado só avisava: um pedido para agir também está na sessão.
      await db.update(followups).set({ readOnly: false }).where(eq(followups.id, waiting.id));
      return;
    }
    if (verdict === "exhausted") console.error(`retomada de ${spec.agent.slug}: ${RESUMES_PER_DAY} retomadas em 24 h; o neoterm parou de tentar`);
    if (verdict !== "schedule") return;

    await db.insert(followups).values({
      agentId: spec.agentRow.id,
      conversationId: spec.conversationId,
      reason: REASON,
      kind: "plan_limit",
      readOnly: spec.readOnly === true,
      dueAt: resumeAt,
    });
    const when = describeWhen(resumeAt, (await readSettings()).timezone, at);
    const what = spec.groupId ? `o turno de ${spec.agent.slug} neste grupo` : "esta conversa";
    await db.insert(messages).values({
      conversationId: spec.conversationId,
      author: "system",
      agentId: spec.agentRow.id,
      text: switched
        ? `O plano da conta ${account} chegou ao limite. A conta em uso agora é a ${switched}: o neoterm retoma ${what} nela em seguida.`
        : `O plano do Claude chegou ao limite. O neoterm retoma ${what} sozinho ${when}, depois da renovação.`,
      meta: { notice: "plan_limit" },
    });
    bus.changed("messages", spec.scope);
    bus.changed("routines");
    // Marcada para agora (a conta mudou, talvez nesta mesma hora, pela troca automática): a passada que
    // a troca pediu pode ter rodado antes de a retomada existir. Pede outra, para ela rodar já.
    if (switched) this.#wake();
  }

  /**
   * A conta do Claude mudou (src/accounts.ts): as retomadas que esperavam a renovação do plano da
   * conta anterior ficam para agora. A varredura seguinte do agendador as roda, na conta nova.
   */
  async retryNow(): Promise<number> {
    const { db, bus, now } = this.#core;
    const at = now();
    const moved = await db
      .update(followups)
      .set({ dueAt: at })
      .where(and(eq(followups.kind, "plan_limit"), eq(followups.status, "scheduled"), gt(followups.dueAt, at)))
      .returning({ id: followups.id });
    if (moved.length > 0) bus.changed("routines");
    return moved.length;
  }

  /** A pessoa retomou a conversa e o turno terminou bem: a retomada que esperava não precisa mais rodar. */
  async #clear(spec: TurnSpec): Promise<void> {
    if (spec.mode !== "interactive") return;
    const { db, bus, now } = this.#core;
    const cancelled = await db
      .update(followups)
      .set({ status: "cancelled", finishedAt: now() })
      .where(and(this.#session(spec), inArray(followups.status, ["scheduled", "running"])))
      .returning({ id: followups.id });
    if (cancelled.length > 0) bus.changed("routines");
  }

  #session(spec: TurnSpec) {
    return and(eq(followups.agentId, spec.agentRow.id), eq(followups.conversationId, spec.conversationId), eq(followups.kind, "plan_limit"));
  }
}
