import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { and, asc, count, desc, eq, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { Delivery } from "../agents/deliver.ts";
import { REVIEWER_NAME } from "../agents/identity.ts";
import { raiseAttention, resolveAttentionOf } from "../attention.ts";
import { type Effort, readSettings } from "../config.ts";
import type { Core } from "../core.ts";
import { type Database, errorMessage } from "../db/client.ts";
import { expectations, reviewChecks, reviewRounds, reviews } from "../db/schema.ts";
import type { ToolCaller } from "../mcp/hub.ts";
import { describeWhen } from "../routines/schedule.ts";
import { ClaudeError, IDLE_LIMIT_MS, type PlanUsage, planLimitRetryAt, runClaude, TurnInput } from "../runner/claude.ts";
import { TurnSettler } from "../runner/turn.ts";
import { teamSkills } from "../skills.ts";
import { markedPidsByAgent, stopProcesses } from "../processes.ts";
import { type Account, activeAccount, type LimitReached, switchedSince } from "../accounts.ts";
import { duration } from "../tui/format.ts";
import { getGroupById } from "../groups/store.ts";
import { conversationById } from "../store/conversations.ts";
import { CHECK_FILE, CheckFileProblem, Checks, CHECKS_AT_ONCE, checkDuration, checkOutcome, passedCheckLines, readCheckCommand, type ReviewCheck } from "./checks.ts";
import { type Expectation, type ExpectationVersion, ExpectationRefused, getExpectation, getVersion } from "./expectations.ts";
import { findingStatements, recordPending } from "./findings.ts";
import { blockingLines, readVerdict, type Verdict } from "./verdict.ts";

/*
 * Pedir revisão (Parte 2 da ferramenta de revisão). O autor pede com request_review; o revisor roda
 * numa sessão própria do Claude Code, na pasta do projeto, com a skill hw:revisao; o veredito (o
 * bloco hw-veredito) entra na conversa do autor, que é acordado para continuar.
 *
 * UMA REVISÃO POR EXPECTATIVA, EM RODADAS. A primeira rodada cria a sessão do revisor; as seguintes a
 * retomam, com o veredito anterior no pedido. A pasta de trabalho é sempre a da expectativa: o
 * Claude Code guarda a sessão pela pasta, e outra pasta não a acharia. O revisor confere o commit e,
 * se a pasta do autor estiver em outro, usa uma worktree temporária (Passo 0 da hw:revisao).
 *
 * A CHECAGEM DO PROJETO VEM ANTES (src/review/checks.ts). Se o projeto declara um comando em
 * .neoterm/review-check.sh (lido do commit base), o pedido não abre a rodada: grava a checagem, que
 * roda o comando no commit pedido. Passou, a rodada entra na fila do revisor, e o pedido a ele leva o
 * resultado; falhou, a rodada não abre e não conta na regra das rodadas sem aprovação. Sem o arquivo,
 * a rodada abre no pedido, como sempre.
 *
 * A FILA FICA NO BANCO. No máximo REVIEWS_AT_ONCE rodadas rodam ao mesmo tempo (uma revisão profunda
 * gasta muito do plano, que é de todos os agentes); as outras esperam por ordem de chegada. O
 * despacho anda quando um pedido chega, quando uma rodada termina e na varredura de 30 s. Num
 * restart, a rodada que rodava volta para a fila e continua na mesma sessão (até REVIEW_ATTEMPTS
 * vezes); o veredito que faltava entregar é entregue quando o motor volta. No limite do plano, a
 * rodada espera a renovação, e nenhuma outra começa até lá.
 *
 * O VEREDITO É CONFERIDO (src/review/verdict.ts). Sem o bloco, ou com ele incoerente, o neoterm pede a
 * correção uma vez, na mesma sessão; se vier errado de novo, a rodada falha, e a falha é entregue.
 *
 * A TERCEIRA RODADA SEGUIDA SEM APROVAÇÃO VAI PARA A PESSOA (Parte 3). Conta toda rodada que terminou
 * sem aprovação, com mudanças ou com falha, desde o começo da revisão ou desde a última aprovada. Na
 * terceira, o neoterm abre um item em "precisa de você" (um por revisão), e o veredito diz ao autor
 * para não pedir outra rodada antes de a pessoa decidir. Uma rodada aprovada fecha o item.
 *
 * O COMMIT APROVADO FICA REGISTRADO na rodada que o aprovou (approvalOf): é o que a trava de push dos
 * agentes confere (src/runner/push-gate.ts).
 *
 * O QUE O REVISOR DEIXA RODANDO É ENCERRADO (stopReviewerLeftovers). Os processos da sessão dele levam
 * a marca revisor-<n> (src/processes.ts); quando a rodada termina, ou volta para a fila no limite do
 * plano, o que ainda tem a marca é órfão: um teste preso num laço, um servidor. Ao ligar, também o que
 * sobrou do motor anterior. A pessoa não vê esses processos na interface, que mostra os dos agentes.
 *
 * CADA TURNO DO REVISOR TEM TETO (REVIEW_TURN_LIMIT_MS). Parado, sem nada no fluxo, o runClaude já o
 * encerra em 20 min; o teto pega o revisor que não para de trabalhar, que seguraria a vaga e gastaria
 * o plano sem fim. Estourou, o processo morre e a rodada falha, mesmo que ele já tenha respondido algo:
 * só vale o veredito de um turno que terminou.
 *
 * O TURNO DO REVISOR ACABA NA RESPOSTA, e o prompt de sistema diz isso a ele. Sem subagente rodando, a
 * entrada fecha quando ele responde (TurnSettler); o que ficou em segundo plano morre com a sessão, e
 * o que sobrar o stopReviewerLeftovers encerra. Na revisão 188 (09/12/2026), o revisor respondeu
 * "mando o veredito assim que ela terminar" para uma suíte de 27 min, e o resultado se perdeu duas
 * vezes. Por isso a linha de espera: a verificação longa vai para segundo plano e ele espera no mesmo
 * turno, com o teto e o limite parado deste arquivo e do runClaude.
 */

export const REVIEWS_AT_ONCE = 2;
export const REVIEW_ATTEMPTS = 3;
/** O teto de um turno do revisor. As revisões medidas levaram de 5 a 47 min; a pessoa pode mudar. */
export const REVIEW_TURN_LIMIT_MS = 2 * 3_600_000;
/** Quantas rodadas seguidas sem aprovação levam a decisão para a pessoa. */
export const ROUNDS_BEFORE_PERSON = 3;
/**
 * O esforço de todo turno do revisor, fixo: não segue o esforço padrão dos agentes (a pessoa em
 * 02/12/2026: "nao, usa o medio"). O modelo, sim, é o padrão.
 */
export const REVIEWER_EFFORT: Effort = "medium";

const run = promisify(execFile);

export class ReviewRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReviewRefused";
  }
}

export type Review = typeof reviews.$inferSelect;
export type ReviewRound = typeof reviewRounds.$inferSelect;

/** O prompt de sistema do revisor. Começa com "Você é revisor", que é como o Claude falso dos testes o acha. */
export const REVIEWER_SYSTEM = [
  "Você é revisor, o revisor de código do neoterm. Você não escreveu o código e não tem a opinião do autor: só o pedido, a expectativa, o commit e como o autor testou.",
  "Revise com a skill hw:revisao e siga o que ela manda, inclusive o bloco json hw-veredito no fim da resposta. Responda em pt-BR.",
  "Só leia e rode coisas: não edite arquivos versionados, não faça commit nem push, não mude a branch da pasta do autor. Experimentos numa worktree temporária, removida no fim. Remova só o que você criou (git worktree remove na sua worktree): nunca a pasta de cima, como /tmp/hw-revisao, nem o que for de outra revisão, que pode estar rodando ao mesmo tempo.",
  "Nunca acesse produção, serviço externo real nem credencial de produção, e não mande mensagem para ninguém.",
  // A espera (revisão 188). Os 10 min são o máximo de uma chamada do Bash no Claude Code.
  `Seu turno acaba quando você responde, e não há outro para mandar o resultado depois: nunca responda "mando quando terminar". O que fica em segundo plano termina com a sessão, e no fim da rodada o neoterm encerra o que você deixou rodando. Verificação mais longa que uma chamada (10 min): rode em segundo plano, com a saída num arquivo, e espere neste turno, em chamadas de até 10 min (timeout 600000), até ter o resultado; só então responda. Container, rode sem -d: com -d, ele escapa do encerramento e fica rodando sem dono. O turno tem teto de ${duration(REVIEW_TURN_LIMIT_MS)} e é encerrado depois de ${duration(IDLE_LIMIT_MS)} parado; se a verificação não couber, marque o item como nao_verificavel e diga por quê.`,
].join("\n");

/** O que o autor manda no request_review. */
type RequestInput = { expectation: number; commit: string; base: string; request: string; tested: string; folder?: string };

/**
 * Como terminou um turno do revisor: respondeu; parou no limite do plano; a sessão dele sumiu (o
 * histórico do Claude Code foi apagado) e uma nova foi aberta; o motor está parando; ou deu erro.
 */
type Turn =
  | { kind: "answer"; text: string }
  | { kind: "limit"; until: Date }
  | { kind: "lost" }
  | { kind: "stopped" }
  | { kind: "error"; error: string };

export class Reviews {
  readonly #core: Core;
  readonly #deliver: (delivery: Delivery) => Promise<unknown>;
  readonly #planUsage: () => PlanUsage | null;
  readonly #turnLimitMs: number;
  readonly #onLimit: LimitReached;
  /** As rodadas que este motor está rodando ("revisão:rodada"). */
  readonly #active = new Set<string>();
  readonly #checks: Checks;
  /** Um pedido por vez: entre ver que nada está pendente e gravar, outro pedido não entra. */
  #requesting: Promise<unknown> = Promise.resolve();
  readonly #aborts = new Set<AbortController>();
  /** Até quando o plano está no limite: nenhuma rodada começa antes. */
  #pausedUntil = 0;
  #filling = false;
  #again = false;
  #stopped = false;

  constructor(
    core: Core,
    options: {
      deliver: (delivery: Delivery) => Promise<unknown>;
      planUsage?: () => PlanUsage | null;
      /** O teto de um turno do revisor; sem isto, REVIEW_TURN_LIMIT_MS (os testes encurtam). */
      turnLimitMs?: number;
      /** Uma rodada bateu no limite numa conta: o motor pode trocar de conta antes da decisão. */
      onLimit?: LimitReached;
      /** O teto de uma checagem; sem isto, CHECK_LIMIT_MS (os testes encurtam). */
      checkLimitMs?: number;
    },
  ) {
    this.#onLimit = options.onLimit ?? (async () => {});
    this.#core = core;
    this.#deliver = options.deliver;
    this.#planUsage = options.planUsage ?? (() => null);
    this.#turnLimitMs = options.turnLimitMs ?? REVIEW_TURN_LIMIT_MS;
    this.#checks = new Checks(core, {
      deliver: options.deliver,
      opened: () => this.#kick(),
      ...(options.checkLimitMs !== undefined ? { limitMs: options.checkLimitMs } : {}),
    });
  }

  /** O pedido do autor. Devolve o texto da resposta; recusa com ReviewRefused. */
  request(caller: ToolCaller, input: RequestInput): Promise<string> {
    const answer = this.#requesting.then(() => this.#request(caller, input));
    this.#requesting = answer.catch(() => {});
    return answer;
  }

  async #request(caller: ToolCaller, input: RequestInput): Promise<string> {
    const { db } = this.#core;
    let expectation: Expectation;
    let version: ExpectationVersion;
    try {
      ({ expectation, version } = await getVersion(db, input.expectation));
    } catch (error) {
      if (error instanceof ExpectationRefused) throw new ReviewRefused(error.message);
      throw error;
    }
    if (expectation.agentId !== caller.agentId) {
      throw new ReviewRefused(`a expectativa ${expectation.number} é de ${expectation.agentSlug}; quem pede a revisão é quem a registrou`);
    }
    if (input.folder?.trim() && resolve(input.folder.trim()) !== expectation.folder) {
      throw new ReviewRefused(`a expectativa ${expectation.number} é da pasta ${expectation.folder}; a revisão roda nela`);
    }
    const request = input.request.trim();
    const tested = input.tested.trim();
    if (!request) throw new ReviewRefused("mande o pedido original da tarefa, nas palavras de quem pediu");
    if (!tested) throw new ReviewRefused("diga como você testou");
    if (!(await teamSkills((await readSettings()).skills))) {
      throw new ReviewRefused("as skills do time não estão configuradas, e sem a hw:revisao não há revisão; peça à pessoa para configurar");
    }
    const commit = await resolveCommit(expectation.folder, input.commit);
    if (!commit) throw new ReviewRefused(`o commit ${input.commit} não existe no repositório de ${expectation.folder}`);
    const base = await resolveCommit(expectation.folder, input.base);
    if (!base) throw new ReviewRefused(`a base ${input.base} não existe no repositório de ${expectation.folder}`);
    let command: string | undefined;
    try {
      command = await readCheckCommand(expectation.folder, base);
    } catch (error) {
      if (error instanceof CheckFileProblem) throw new ReviewRefused(error.message);
      throw error;
    }

    const [existing] = await db.select().from(reviews).where(eq(reviews.expectationNumber, expectation.number));
    if (existing) {
      const [pending] = await db
        .select()
        .from(reviewRounds)
        .where(and(eq(reviewRounds.reviewNumber, existing.number), inArray(reviewRounds.status, ["queued", "running"])));
      if (pending) throw new ReviewRefused(`a rodada ${pending.round} da revisão ${existing.number} ainda não terminou; o veredito chega nesta conversa`);
      const [checking] = await db
        .select()
        .from(reviewChecks)
        .where(and(eq(reviewChecks.reviewNumber, existing.number), inArray(reviewChecks.status, ["queued", "running"])));
      if (checking) {
        throw new ReviewRefused(
          `a checagem antes da rodada ${checking.round} da revisão ${existing.number} ainda não terminou; se ela passar, a rodada entra na fila do revisor sem outro pedido, e o resultado chega nesta conversa`,
        );
      }
    }
    if (command) return this.#requestCheck(caller, { expectation, version, existing, commit, base, request, tested, command });
    const round = {
      expectationVersion: version.version,
      commit,
      base,
      request,
      tested,
      conversationId: caller.conversationId,
      readOnly: caller.readOnly === true,
    };
    let created: ReviewRound | undefined;
    try {
      if (existing) {
        [created] = await db
          .insert(reviewRounds)
          .values({
            ...round,
            reviewNumber: existing.number,
            round: sql`(select coalesce(max(${reviewRounds.round}), 0) + 1 from ${reviewRounds} where ${reviewRounds.reviewNumber} = ${existing.number})`,
          })
          .returning();
      } else {
        const [, rounds] = await db.batch([
          db
            .insert(reviews)
            .values({
              expectationNumber: expectation.number,
              agentId: caller.agentId,
              agentSlug: caller.slug,
              folder: expectation.folder,
              sessionId: crypto.randomUUID(),
            })
            .returning(),
          db
            .insert(reviewRounds)
            .values({ ...round, reviewNumber: sql`last_insert_rowid()`, round: 1 })
            .returning(),
        ]);
        created = rounds[0];
      }
    } catch (error) {
      // Dois pedidos juntos da mesma revisão: o índice das pendentes deixa passar um.
      if (/UNIQUE constraint failed/i.test(String((error as { cause?: unknown }).cause ?? error))) {
        throw new ReviewRefused("já há uma rodada desta revisão pedida; o veredito chega nesta conversa");
      }
      throw error;
    }
    if (!created) throw new Error("não consegui pedir a revisão");
    this.#core.bus.changed("reviews");
    const later = queueText(await this.#ahead(created));
    this.#kick();
    const decided = await this.#decidedText(created.reviewNumber, created.round);
    return `Revisão ${created.reviewNumber}, rodada ${created.round} pedida (expectativa ${expectation.number}, versão ${version.version}, commit ${commit.slice(0, 7)}). O revisor trabalha numa sessão própria; o veredito chega nesta conversa e você vai ser acordado para continuar. Não peça de novo.${later}${decided}`;
  }

  /**
   * O pedido de um projeto com checagem (CHECK_FILE na base): grava a checagem, e não a rodada. A
   * rodada é gravada quando ela passa (src/review/checks.ts).
   */
  async #requestCheck(
    caller: ToolCaller,
    input: { expectation: Expectation; version: ExpectationVersion; existing: Review | undefined; commit: string; base: string; request: string; tested: string; command: string },
  ): Promise<string> {
    const { db } = this.#core;
    const { expectation, existing } = input;
    const fields = {
      expectationVersion: input.version.version,
      commit: input.commit,
      base: input.base,
      request: input.request,
      tested: input.tested,
      conversationId: caller.conversationId,
      readOnly: caller.readOnly === true,
      command: input.command,
    };
    let created: ReviewCheck | undefined;
    try {
      if (existing) {
        [created] = await db
          .insert(reviewChecks)
          .values({
            ...fields,
            reviewNumber: existing.number,
            round: sql`(select coalesce(max(${reviewRounds.round}), 0) + 1 from ${reviewRounds} where ${reviewRounds.reviewNumber} = ${existing.number})`,
          })
          .returning();
      } else {
        const [, checks] = await db.batch([
          db
            .insert(reviews)
            .values({ expectationNumber: expectation.number, agentId: caller.agentId, agentSlug: caller.slug, folder: expectation.folder, sessionId: crypto.randomUUID() })
            .returning(),
          db
            .insert(reviewChecks)
            .values({ ...fields, reviewNumber: sql`last_insert_rowid()`, round: 1 })
            .returning(),
        ]);
        created = checks[0];
      }
    } catch (error) {
      if (/UNIQUE constraint failed/i.test(String((error as { cause?: unknown }).cause ?? error))) {
        throw new ReviewRefused("já há uma checagem desta revisão pedida; o resultado chega nesta conversa");
      }
      throw error;
    }
    if (!created) throw new Error("não consegui pedir a checagem");
    this.#core.bus.changed("reviews");
    const later = queueText(await this.#checks.ahead(created), CHECKS_AT_ONCE, ["checagem", "checagens"]);
    this.#checks.kick();
    const decided = await this.#decidedText(created.reviewNumber, created.round);
    const r = created.round;
    return `Revisão ${created.reviewNumber}: antes da rodada ${r}, o neoterm roda a checagem do projeto (${CHECK_FILE}, como está na base ${input.base.slice(0, 7)}) numa worktree no commit ${input.commit.slice(0, 7)}. Se ela passar, a rodada ${r} entra na fila do revisor com o resultado dela (expectativa ${expectation.number}, versão ${input.version.version}), e o veredito chega nesta conversa. Se falhar, a rodada não abre nem conta como rodada sem aprovação, e o fim da saída chega nesta conversa. Nos dois casos você vai ser acordado. Não peça de novo.${later}${decided}`;
  }

  /** O aviso de quem pede uma rodada depois de ROUNDS_BEFORE_PERSON rodadas seguidas sem aprovação. */
  async #decidedText(reviewNumber: number, round: number): Promise<string> {
    if (round <= 1) return "";
    const [previous] = await this.#core.db
      .select()
      .from(reviewRounds)
      .where(and(eq(reviewRounds.reviewNumber, reviewNumber), eq(reviewRounds.round, round - 1)));
    const streak = previous ? (await unapprovedStreak(this.#core.db, previous)).rounds : 0;
    return streak >= ROUNDS_BEFORE_PERSON ? ` Esta revisão já teve ${streak} rodadas seguidas sem aprovação: esta só vale se a pessoa decidiu seguir.` : "";
  }

  /** A varredura de 30 s: o que esperava vaga ou a renovação do plano anda. */
  async sweep(): Promise<void> {
    this.#kick();
    this.#checks.kick();
  }

  /**
   * Ao ligar, antes da varredura: a rodada que rodava volta para a fila (ou falha, depois de
   * REVIEW_ATTEMPTS começos), e o veredito devido é entregue.
   */
  async recover(): Promise<void> {
    const { db, now } = this.#core;
    // Nenhuma rodada roda ainda: o que tem marca de revisor sobrou do motor anterior.
    await stopReviewerLeftovers();
    await db.batch([
      db
        .update(reviewRounds)
        .set({ status: "failed", error: "o neoterm reiniciou no meio desta rodada vezes demais", finishedAt: now(), delivery: "owed" })
        .where(and(eq(reviewRounds.status, "running"), sql`${reviewRounds.attempts} >= ${REVIEW_ATTEMPTS}`)),
      db.update(reviewRounds).set({ status: "queued" }).where(eq(reviewRounds.status, "running")),
    ]);
    // Os vereditos que terminaram sem ir para o registro dos achados entram antes de qualquer rodada nova.
    await recordPending(db);
    for (const owed of await db.select().from(reviewRounds).where(eq(reviewRounds.delivery, "owed")).orderBy(asc(reviewRounds.createdAt))) {
      void this.#deliverRound(owed);
    }
    await this.#checks.recover();
    this.#kick();
  }

  /**
   * A conta do Claude mudou (src/accounts.ts): o limite que pausava as revisões era o da conta
   * anterior. As rodadas que esperavam a renovação voltam para a fila agora.
   */
  async retryNow(): Promise<void> {
    this.#pausedUntil = 0;
    await this.#core.db
      .update(reviewRounds)
      .set({ notBefore: null })
      .where(and(eq(reviewRounds.status, "queued"), gt(reviewRounds.notBefore, this.#core.now())));
    this.#kick();
  }

  stop(): void {
    this.#stopped = true;
    for (const abort of this.#aborts) abort.abort();
    this.#checks.stop();
  }

  /** Quantas rodadas estão na frente desta: as que rodam e as que estão na fila desde antes. */
  async #ahead(round: ReviewRound): Promise<number> {
    const [row] = await this.#core.db
      .select({ value: count() })
      .from(reviewRounds)
      .where(
        or(
          eq(reviewRounds.status, "running"),
          and(eq(reviewRounds.status, "queued"), sql`${reviewRounds.createdAt} < ${round.createdAt.getTime()}`),
        ),
      );
    return row?.value ?? 0;
  }

  #kick(): void {
    if (this.#stopped) return;
    if (this.#filling) {
      this.#again = true;
      return;
    }
    this.#filling = true;
    void this.#fill()
      .catch((error: unknown) => console.error(`revisões: ${errorMessage(error)}`))
      .finally(() => {
        this.#filling = false;
        if (this.#again) {
          this.#again = false;
          this.#kick();
        }
      });
  }

  /** Começa rodadas da fila até o teto, por ordem de chegada. */
  async #fill(): Promise<void> {
    const { db, now } = this.#core;
    while (!this.#stopped && this.#active.size < REVIEWS_AT_ONCE && now().getTime() >= this.#pausedUntil) {
      const at = now();
      const [next] = await db
        .select()
        .from(reviewRounds)
        .where(and(eq(reviewRounds.status, "queued"), or(isNull(reviewRounds.notBefore), lte(reviewRounds.notBefore, at))))
        .orderBy(asc(reviewRounds.createdAt))
        .limit(1);
      if (!next) return;
      const [claimed] = await db
        .update(reviewRounds)
        .set({ status: "running", attempts: sql`${reviewRounds.attempts} + 1`, startedAt: at, notBefore: null })
        .where(and(eq(reviewRounds.reviewNumber, next.reviewNumber), eq(reviewRounds.round, next.round), eq(reviewRounds.status, "queued")))
        .returning();
      if (!claimed) continue;
      this.#core.bus.changed("reviews");
      const key = `${claimed.reviewNumber}:${claimed.round}`;
      this.#active.add(key);
      void this.#run(claimed)
        // Parando, a rodada fica "running": o próximo início a devolve para a fila.
        .catch((error: unknown) => (this.#stopped ? undefined : this.#finish(claimed, { error: errorMessage(error) })))
        .catch((error: unknown) => console.error(`revisão ${key}: ${errorMessage(error)}`))
        .finally(() => {
          this.#active.delete(key);
          this.#kick();
        });
    }
  }

  /** Uma rodada, do pedido ao veredito conferido. */
  async #run(round: ReviewRound): Promise<void> {
    const { db } = this.#core;
    if (round.attempts > REVIEW_ATTEMPTS) {
      await this.#finish(round, { error: `a rodada começou ${round.attempts} vezes sem terminar` });
      return;
    }
    const [review] = await db.select().from(reviews).where(eq(reviews.number, round.reviewNumber));
    if (!review) return;
    const settings = await readSettings();
    const skills = await teamSkills(settings.skills);
    if (!skills) {
      await this.#finish(round, { error: "as skills do time não estão configuradas, e sem a hw:revisao não há revisão" });
      return;
    }
    const { version } = await getVersion(db, review.expectationNumber, round.expectationVersion);
    const context = { round: round.round, commit: round.commit, items: version.items };
    // A conta em uso quando a rodada começa: a rodada inteira (e a correção) roda nela.
    const account = await activeAccount(settings);
    const turn = (prompt: string, opening: boolean) => this.#turn(review, round, prompt, { pluginDir: skills.pluginDir, model: settings.defaultModel, opening, account });

    let text = round.output;
    if (!text) {
      const prompt = round.promptSent ? continuePrompt(round) : await this.#roundPrompt(review, round, version);
      let answer = await turn(prompt, true);
      // A sessão sumiu e uma nova foi aberta: o pedido inteiro, nela.
      if (answer.kind === "lost") answer = await turn(await this.#roundPrompt(review, round, version), true);
      if (answer.kind !== "answer") return this.#stopTurn(round, answer, account);
      text = answer.text;
      await db.update(reviewRounds).set({ output: text }).where(this.#key(round));
    }
    let read = readVerdict(text, context);
    if (!read.ok && !round.correctionAsked) {
      // A marca vai junto com a resposta corrigida, numa escrita só: se o turno parar, ou o motor cair,
      // antes de ela chegar, a correção é pedida de novo da próxima vez.
      const answer = await turn(correctionPrompt(read.problems, round), false);
      if (answer.kind !== "answer") return this.#stopTurn(round, answer, account);
      text = answer.text;
      await db.update(reviewRounds).set({ output: text, correctionAsked: true }).where(this.#key(round));
      read = readVerdict(text, context);
    }
    await this.#finish(round, read.ok ? { verdict: read.verdict } : { error: `o revisor não entregou um veredito válido: ${read.problems.join("; ")}` });
  }

  /** O turno parou sem resposta: no limite do plano, espera a renovação; parando, fica para o próximo início; senão, falha. */
  async #stopTurn(round: ReviewRound, stop: Exclude<Turn, { kind: "answer" }>, account: Account): Promise<void> {
    if (stop.kind === "stopped") return;
    if (stop.kind === "error" || stop.kind === "lost") {
      await this.#finish(round, { error: stop.kind === "lost" ? "a sessão do revisor sumiu duas vezes" : stop.error });
      return;
    }
    // O limite foi da conta em que a rodada rodou. Se a pessoa trocou de conta no meio, a conta em uso
    // está livre dele: a rodada volta para a fila sem esperar, e as outras não param.
    // Antes de voltar para a fila: dali ela pode começar de novo, com a mesma marca.
    await stopReviewerLeftovers(round.reviewNumber);
    await this.#onLimit(account.name, stop.until);
    const switched = await switchedSince(account.name);
    if (!switched) this.#pausedUntil = Math.max(this.#pausedUntil, stop.until.getTime());
    // Volta para a fila sem contar a tentativa: o limite não é culpa da rodada.
    await this.#core.db
      .update(reviewRounds)
      .set({ status: "queued", notBefore: switched ? null : stop.until, attempts: sql`${reviewRounds.attempts} - 1` })
      .where(and(this.#key(round), eq(reviewRounds.status, "running")));
    this.#core.bus.changed("reviews");
  }

  /** Um turno do revisor na sessão da revisão. */
  async #turn(review: Review, round: ReviewRound, prompt: string, options: { pluginDir: string; model: string; opening: boolean; account: Account }): Promise<Turn> {
    const { db, bus, now } = this.#core;
    const [current] = await db.select().from(reviews).where(eq(reviews.number, review.number));
    const session = current ?? review;
    const abort = new AbortController();
    this.#aborts.add(abort);
    let overtime = false;
    const limit = setTimeout(() => {
      overtime = true;
      abort.abort();
    }, this.#turnLimitMs);
    const input = new TurnInput({ injectable: false });
    const settler = new TurnSettler(input);
    let text = "";
    let failure: string | undefined;
    try {
      for await (const event of runClaude({
        prompt,
        cwd: session.folder,
        model: options.model,
        effort: REVIEWER_EFFORT,
        systemPrompt: REVIEWER_SYSTEM,
        addDirs: [],
        pluginDirs: [options.pluginDir],
        sessionId: session.sessionId,
        resume: session.sessionStarted,
        agent: reviewerSlug(session.number),
        account: options.account,
        input,
        signal: abort.signal,
      })) {
        if (event.type === "init") {
          if (!session.sessionStarted) {
            await db.update(reviews).set({ sessionStarted: true }).where(eq(reviews.number, session.number));
            session.sessionStarted = true;
          }
          if (options.opening && !round.promptSent) {
            await db.update(reviewRounds).set({ promptSent: true }).where(this.#key(round));
            round.promptSent = true;
          }
        }
        if (event.type === "plan_usage") bus.emit({ type: "plan_usage", usage: event.usage, account: options.account.name });
        if (event.type === "result") {
          if (!event.ok) {
            failure = event.text || "o revisor parou sem responder";
            input.finish();
            break;
          }
          if (event.text.trim()) text = event.text;
        }
        settler.see(event);
      }
    } catch (error) {
      if (this.#stopped) return { kind: "stopped" };
      // Estourou o teto: o processo morreu no meio. O que ele tiver respondido antes não vale.
      if (overtime) return { kind: "error", error: `o revisor passou de ${duration(this.#turnLimitMs)} neste turno e foi encerrado` };
      // A sessão sumiu (o histórico do Claude Code foi apagado): abre outra, para o pedido inteiro.
      if (error instanceof ClaudeError && !error.started && session.sessionStarted) {
        await db.update(reviews).set({ sessionId: crypto.randomUUID(), sessionStarted: false }).where(eq(reviews.number, session.number));
        await db.update(reviewRounds).set({ promptSent: false, correctionAsked: false }).where(this.#key(round));
        round.promptSent = false;
        return { kind: "lost" };
      }
      return { kind: "error", error: errorMessage(error) };
    } finally {
      clearTimeout(limit);
      settler.dispose();
      input.close();
      this.#aborts.delete(abort);
    }
    if (this.#stopped) return { kind: "stopped" };
    if (failure) {
      const until = planLimitRetryAt(failure, now(), this.#planUsage());
      return until ? { kind: "limit", until } : { kind: "error", error: failure };
    }
    if (!text) return { kind: "error", error: "o revisor terminou sem resposta" };
    return { kind: "answer", text };
  }

  /**
   * Termina a rodada e, no mesmo UPDATE, deixa o veredito (ou a falha) devido a quem pediu. No mesmo
   * lote, os achados do veredito vão para o registro (src/review/findings.ts).
   */
  async #finish(round: ReviewRound, result: { verdict: Verdict } | { error: string }): Promise<void> {
    const { db, bus } = this.#core;
    const verdict = "verdict" in result ? result.verdict : null;
    const finished = {
      status: verdict ? ("done" as const) : ("failed" as const),
      verdict,
      verdictStatus: verdict?.status ?? null,
      blockers: verdict ? verdict.achados.filter((finding) => finding.nivel === "bloqueia").length : null,
      error: "error" in result ? result.error : null,
      finishedAt: this.#core.now(),
      delivery: "owed" as const,
      findingsRecorded: true,
    };
    const [updated] = await db.batch([
      db
        .update(reviewRounds)
        .set(finished)
        .where(and(this.#key(round), eq(reviewRounds.status, "running")))
        .returning(),
      ...findingStatements(db, { ...round, ...finished }),
    ]);
    const done = (updated as ReviewRound[])[0];
    if (done) bus.changed("reviews");
    // Antes de o autor saber do veredito: a próxima rodada desta revisão (a mesma marca) só começa
    // depois que ele pede.
    await stopReviewerLeftovers(round.reviewNumber);
    // A entrega acorda o autor, e o turno dele pode ser longo: a vaga da revisão não espera por ele.
    if (done) void this.#deliverRound(done);
  }

  /**
   * A nota e a marca de entregue vão juntas; se a entrega falhar, fica devida para o próximo início.
   * Antes, a contagem: na terceira rodada seguida sem aprovação, o item da pessoa; na aprovada, o
   * fecho dele. As duas coisas aguentam ser feitas de novo (a entrega devida é refeita no início).
   */
  async #deliverRound(round: ReviewRound): Promise<void> {
    const { db } = this.#core;
    try {
      const [review] = await db.select().from(reviews).where(eq(reviews.number, round.reviewNumber));
      if (!review) return;
      const { expectation } = await getExpectation(db, review.expectationNumber);
      const streak = await unapprovedStreak(db, round);
      await this.#escalate(review, expectation, round, streak);
      const markDelivered = db
        .update(reviewRounds)
        .set({ delivery: "done" })
        .where(and(this.#key(round), eq(reviewRounds.delivery, "owed")));
      await this.#deliver({ ...roundDelivery(review, expectation, round, streak.rounds), withNote: markDelivered });
      await markDelivered;
    } catch (error) {
      console.error(`revisão ${round.reviewNumber}, rodada ${round.round}: não entreguei o veredito: ${errorMessage(error)}`);
    }
  }

  /** O item da pessoa: aberto (ou atualizado) na terceira rodada seguida sem aprovação, fechado na aprovada. */
  async #escalate(review: Review, expectation: Expectation, round: ReviewRound, streak: Streak): Promise<void> {
    const { db, bus } = this.#core;
    try {
      if (round.verdictStatus === "aprovado") {
        await resolveAttentionOf(db, bus, { kind: "review_decision", reviewNumber: review.number });
      } else if (streak.rounds >= ROUNDS_BEFORE_PERSON) {
        // O veredito foi para a conversa em que a rodada foi pedida: num grupo, o item aponta para ele.
        const conversation = await conversationById(db, round.conversationId);
        const group = conversation?.groupId ? await getGroupById(db, conversation.groupId) : undefined;
        await raiseAttention(db, bus, {
          kind: "review_decision",
          agentId: review.agentId,
          ...(group ? { groupId: group.id } : {}),
          reviewNumber: review.number,
          text: decisionText(review, expectation, round, streak, group?.slug),
        });
      }
    } catch (error) {
      // O item não segura a entrega do veredito.
      console.error(`revisão ${review.number}, rodada ${round.round}: não abri o item da pessoa: ${errorMessage(error)}`);
    }
  }

  #key(round: ReviewRound) {
    return and(eq(reviewRounds.reviewNumber, round.reviewNumber), eq(reviewRounds.round, round.round));
  }

  /** O pedido de uma rodada: tudo o que a hw:revisao pede, e o veredito anterior da rodada 2 em diante. */
  async #roundPrompt(review: Review, round: ReviewRound, version: ExpectationVersion): Promise<string> {
    const { db } = this.#core;
    const { expectation, versions } = await getExpectation(db, review.expectationNumber);
    const settings = await readSettings();
    const now = this.#core.now();
    const history = versions
      .filter((entry) => entry.version > 1 && entry.version <= version.version)
      .map((entry) => `- versão ${entry.version} (${describeWhen(entry.createdAt, settings.timezone, now)}): ${entry.changeWhat} Por quê: ${entry.changeWhy} Quem pediu: ${entry.changeBy}`);
    const earlier = round.round > 1 ? await db.select().from(reviewRounds).where(eq(reviewRounds.reviewNumber, review.number)) : [];
    const before = earlier.filter((entry) => entry.round < round.round).sort((a, b) => b.round - a.round);
    // O último veredito que existe: uma rodada que falhou no meio não apaga o anterior.
    const previous = before.find((entry) => entry.verdict);
    const failedSince = before.filter((entry) => !entry.verdict && (!previous || entry.round > previous.round));
    const lines = [
      `Pedido de revisão, rodada ${round.round} (revisão ${review.number} da expectativa ${expectation.number}: ${expectation.title}).`,
      "",
      `- Pasta do projeto: ${review.folder}. É a pasta do autor: confirme o commit com git rev-parse HEAD; se ela estiver em outro commit ou com mudanças não commitadas, revise numa worktree temporária no commit pedido, sem mudar a branch dela.`,
      `- Commit: ${round.commit}. Base: ${round.base}. O diff: git diff ${round.base}...${round.commit}.`,
      `- Autor: ${review.agentSlug}.`,
      "",
      "Pedido original:",
      round.request,
      "",
      `Expectativa ${expectation.number}, versão ${version.version} (a versão registrada, que é a que você confere):`,
      "````markdown",
      version.text,
      "````",
      ...(history.length ? ["", "Mudanças registradas na expectativa (o que mudou, por quê, quem pediu):", ...history] : []),
      "",
      "Como o autor testou:",
      round.tested,
    ];
    const [check] = await db
      .select()
      .from(reviewChecks)
      .where(and(eq(reviewChecks.reviewNumber, review.number), eq(reviewChecks.round, round.round), eq(reviewChecks.status, "passed")))
      .orderBy(desc(reviewChecks.id))
      .limit(1);
    if (check) lines.push("", ...passedCheckLines(check));
    if (round.round > 1) {
      lines.push("");
      for (const failed of failedSince.reverse()) lines.push(`A rodada ${failed.round} terminou sem veredito${failed.error ? ` (${failed.error})` : ""}.`);
      if (previous?.verdict) {
        lines.push(
          `O veredito da rodada ${previous.round}, para conferir primeiro (os bloqueantes resolvidos vão em "anteriores"; achado aberto mantém o id; achado novo ganha o próximo número):`,
          "```json hw-veredito",
          JSON.stringify(previous.verdict, null, 2),
          "```",
        );
      }
    }
    lines.push("", `Termine com o bloco json hw-veredito, com "rodada": ${round.round}, "commit": "${round.commit}" e o resultado de cada item da expectativa (${version.items.map((item) => item.id).join(", ")}).`);
    return lines.join("\n");
  }
}

/**
 * O que a resposta do pedido diz da fila: quantas estão na frente, e quantas delas precisam terminar
 * para a sua começar (as vagas livres a deixam começar antes). Vazio se ela começa agora.
 */
export function queueText(ahead: number, atOnce = REVIEWS_AT_ONCE, [one, many]: [string, string] = ["revisão", "revisões"]): string {
  const toFinish = ahead - (atOnce - 1);
  if (toFinish <= 0) return "";
  const front = ahead === 1 ? `Há 1 ${one} na frente` : `Há ${ahead} ${many} na frente`;
  const when = ahead === 1 ? "quando ela terminar" : toFinish === 1 ? "quando uma delas terminar" : `quando ${toFinish} delas terminarem`;
  return ` ${front}; a sua começa ${when}.`;
}

/** O pedido já está na sessão (um restart, ou o limite do plano, cortou a rodada): só continuar. */
function continuePrompt(round: ReviewRound): string {
  return `A rodada ${round.round} desta revisão foi interrompida (o neoterm reiniciou, ou o plano chegou ao limite e já renovou). Continue de onde parou e termine com o bloco json hw-veredito, com "rodada": ${round.round} e "commit": "${round.commit}".`;
}

/** O bloco veio errado: o que consertar. */
function correctionPrompt(problems: readonly string[], round: ReviewRound): string {
  return [
    `O bloco hw-veredito da rodada ${round.round} não está certo:`,
    ...problems.map((problem) => `- ${problem}`),
    "",
    `Mande de novo o veredito, terminando com o bloco json hw-veredito corrigido ("rodada": ${round.round}, "commit": "${round.commit}"). Não precisa revisar de novo o que já revisou.`,
  ].join("\n");
}

/**
 * O que entra na conversa de quem pediu (a nota) e o que o acorda (o chamado). `streak`: quantas
 * rodadas seguidas, até esta, terminaram sem aprovação.
 */
export function roundDelivery(review: Review, expectation: Expectation, round: ReviewRound, streak = 0): Omit<Delivery, "withNote"> {
  const verdict = round.verdict;
  const head = `Revisão da expectativa ${expectation.number}, rodada ${round.round}`;
  const short = round.commit.slice(0, 7);
  const toPerson = verdict?.status !== "aprovado" && streak >= ROUNDS_BEFORE_PERSON;
  let outcome: string;
  let noteText: string;
  let next: string;
  if (verdict?.status === "aprovado") {
    outcome = "aprovado";
    noteText = `${expectation.title} · commit ${short} aprovado.`;
    next = `Siga com o push e o deploy do commit aprovado ${round.commit}, e depois confira cada item da expectativa no ambiente publicado. Suba exatamente este commit (merge --ff-only; sem rebase, amend ou squash): o git dos agentes só sobe commit aprovado.`;
  } else if (verdict) {
    const blocking = blockingLines(verdict);
    outcome = blocking.length ? `mudanças (${blocking.length} ${blocking.length === 1 ? "bloqueia" : "bloqueiam"})` : "mudanças";
    noteText = [`${expectation.title} · commit ${short}.`, ...(blocking.length ? ["Bloqueiam:", ...blocking.map((line) => `- ${line}`)] : [])].join("\n");
    next = `Corrija o que bloqueia e peça a rodada ${round.round + 1} com request_review (expectativa ${expectation.number}): o neoterm passa este veredito ao revisor. Na terceira rodada seguida sem aprovação, a decisão vai para a pessoa.`;
  } else {
    outcome = "falhou";
    noteText = `${expectation.title} · commit ${short}. A revisão não terminou: ${round.error ?? "motivo desconhecido"}.`;
    next = `A revisão não terminou (${round.error ?? "motivo desconhecido"}). Peça de novo com request_review (expectativa ${expectation.number}) se ainda precisar.`;
  }
  if (toPerson) {
    noteText += `\n${streak} rodadas seguidas sem aprovação: a decisão é da pessoa.`;
    next = `Esta é a ${streak}ª rodada seguida sem aprovação: a decisão vai para a pessoa, que já foi avisada em "precisa de você". Não peça outra rodada antes de ela decidir; diga a ela o que está em aberto e o que você propõe.`;
  }
  return {
    slug: review.agentSlug,
    agentId: review.agentId,
    conversationId: round.conversationId,
    from: "revisor",
    note: { title: `${head}: ${outcome}`, text: noteText },
    call: {
      title: `Veredito da revisão ${review.number}, rodada ${round.round}: ${outcome}`,
      text: [round.output ? `A resposta do revisor:\n\n${round.output}` : `A revisão não terminou: ${round.error ?? "motivo desconhecido"}.`, "", next].join("\n"),
    },
    noteIsSummary: true,
    ...(round.readOnly ? { readOnly: true } : {}),
  };
}

/** O SHA completo de um commit no repositório da pasta; undefined se não existe. */
export async function resolveCommit(folder: string, ref: string): Promise<string | undefined> {
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith("-")) return undefined;
  try {
    const { stdout } = await run("git", ["-C", folder, "rev-parse", "--verify", "--quiet", `${trimmed}^{commit}`]);
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

/** As rodadas seguidas sem aprovação até uma rodada, e quantas delas falharam (sem veredito). */
export type Streak = { rounds: number; failed: number };

/**
 * Quantas rodadas seguidas, até esta (inclusive), terminaram sem aprovação: desde a última aprovada,
 * ou desde o começo da revisão. Zero se esta foi aprovada. As rodadas de uma revisão vêm uma depois
 * da outra (uma só pendente por vez), então as anteriores a esta já terminaram.
 */
export async function unapprovedStreak(db: Database, round: Pick<ReviewRound, "reviewNumber" | "round" | "verdictStatus">): Promise<Streak> {
  if (round.verdictStatus === "aprovado") return { rounds: 0, failed: 0 };
  const rows = await db
    .select({ round: reviewRounds.round, status: reviewRounds.status, verdictStatus: reviewRounds.verdictStatus })
    .from(reviewRounds)
    .where(and(eq(reviewRounds.reviewNumber, round.reviewNumber), lte(reviewRounds.round, round.round)));
  const lastApproved = Math.max(0, ...rows.filter((row) => row.verdictStatus === "aprovado").map((row) => row.round));
  const since = rows.filter((row) => row.round > lastApproved);
  return { rounds: since.length, failed: since.filter((row) => row.status === "failed").length };
}

/** O texto do item da pessoa quando uma revisão chega à terceira rodada seguida sem aprovação. */
function decisionText(review: Review, expectation: Expectation, round: ReviewRound, streak: Streak, group?: string): string {
  const failed = streak.failed ? ` (${streak.failed} sem veredito)` : "";
  const last = round.verdict ? `com mudanças${round.blockers ? ` (${round.blockers} ${round.blockers === 1 ? "bloqueia" : "bloqueiam"})` : ""}` : "sem veredito";
  const where = group ? `no grupo #${group}` : `na conversa de ${review.agentSlug}`;
  return `Revisão ${review.number} de ${review.agentSlug} (expectativa ${expectation.number}: ${expectation.title}): ${streak.rounds} rodadas seguidas sem aprovação${failed}; a ${round.round} terminou ${last}. A decisão é sua: o último veredito está ${where}.`;
}

/** Um commit aprovado: a rodada que o aprovou e de quê. */
export type Approval = { review: number; round: number; expectation: number; title: string; agent: string; folder: string; approvedAt: Date | null };

/**
 * A aprovação de um commit (o SHA completo): vale o veredito mais recente sobre ele, em qualquer
 * revisão. Aprovado e depois com mudanças não está aprovado. Uma rodada que falhou sem veredito, ou
 * que ainda não terminou, não conta. undefined se o veredito mais recente não aprovou.
 */
export async function approvalOf(db: Database, commit: string): Promise<Approval | undefined> {
  const [latest] = await db
    .select({
      review: reviewRounds.reviewNumber,
      round: reviewRounds.round,
      expectation: reviews.expectationNumber,
      title: expectations.title,
      agent: reviews.agentSlug,
      folder: reviews.folder,
      approvedAt: reviewRounds.finishedAt,
      verdictStatus: reviewRounds.verdictStatus,
    })
    .from(reviewRounds)
    .innerJoin(reviews, eq(reviews.number, reviewRounds.reviewNumber))
    .innerJoin(expectations, eq(expectations.number, reviews.expectationNumber))
    .where(and(eq(reviewRounds.commit, commit), eq(reviewRounds.status, "done")))
    .orderBy(desc(reviewRounds.finishedAt), desc(reviewRounds.reviewNumber), desc(reviewRounds.round))
    .limit(1);
  if (latest?.verdictStatus !== "aprovado") return undefined;
  const { verdictStatus: _, ...approval } = latest;
  return approval;
}

/** As rodadas da revisão de uma expectativa, para quem lê a expectativa (get_expectation); vazio sem revisão. */
export async function describeReview(db: Database, expectationNumber: number): Promise<string[]> {
  const [review] = await db.select().from(reviews).where(eq(reviews.expectationNumber, expectationNumber));
  if (!review) return [];
  const rounds = await db.select().from(reviewRounds).where(eq(reviewRounds.reviewNumber, review.number)).orderBy(asc(reviewRounds.round));
  const checks = await db.select().from(reviewChecks).where(eq(reviewChecks.reviewNumber, review.number)).orderBy(asc(reviewChecks.id));
  const roundLines = rounds.map((round) => {
    const outcome =
      round.status === "queued"
        ? "na fila"
        : round.status === "running"
          ? "rodando"
          : round.status === "failed"
            ? "falhou"
            : round.verdictStatus === "aprovado"
              ? "aprovado"
              : `mudanças${round.blockers ? ` (${round.blockers} ${round.blockers === 1 ? "bloqueia" : "bloqueiam"})` : ""}`;
    return { at: round.createdAt.getTime(), text: `- rodada ${round.round}, commit ${round.commit.slice(0, 7)}: ${outcome}` };
  });
  const checkLines = checks.map((check) => {
    const took = checkDuration(check);
    const detail = check.status === "error" && check.error ? ` (${check.error})` : "";
    // A checagem que passou vem antes da rodada que ela abriu, gravada no mesmo instante em que ela terminou.
    return { at: check.createdAt.getTime(), text: `- checagem antes da rodada ${check.round}, commit ${check.commit.slice(0, 7)}: ${checkOutcome(check)}${detail}${took ? `, em ${took}` : ""}` };
  });
  const lines = [...checkLines, ...roundLines].sort((a, b) => a.at - b.at).map((line) => line.text);
  const approved = rounds.filter((round) => round.verdictStatus === "aprovado").at(-1);
  return [
    `Revisão ${review.number}:`,
    ...lines,
    approved ? `Commit aprovado: ${approved.commit} (rodada ${approved.round}).` : "Nenhum commit aprovado ainda.",
  ];
}

/**
 * O nome do revisor de uma revisão: a marca (NEOTERM_AGENT) dos processos da sessão dele. Nenhum agente
 * pode ter esse nome (REVIEWER_NAME, src/agents/identity.ts).
 */
export function reviewerSlug(reviewNumber: number): string {
  return `revisor-${reviewNumber}`;
}

/**
 * Encerra o que sessões do revisor deixaram rodando: os processos desta instância com a marca de um
 * revisor. Com `reviewNumber`, só os daquela revisão; sem ele, os de todas (ao ligar). Os dos agentes
 * e os de outra instância ficam. Uma linha no log do motor por revisão. Nunca lança: a conferência não
 * segura a rodada nem o início do motor.
 */
export async function stopReviewerLeftovers(reviewNumber?: number): Promise<void> {
  try {
    for (const [slug, pids] of await markedPidsByAgent()) {
      const number = REVIEWER_NAME.exec(slug)?.[1];
      if (number === undefined || (reviewNumber !== undefined && Number(number) !== reviewNumber)) continue;
      const stopped = await stopProcesses(slug, pids);
      if (stopped.length === 0) continue;
      const many = stopped.length > 1;
      console.log(`revisão ${number}: o revisor deixou ${stopped.length} ${many ? "processos" : "processo"} rodando; encerrei (${many ? "pids" : "pid"} ${stopped.join(", ")})`);
    }
  } catch (error) {
    console.error(`revisões: não consegui conferir o que o revisor deixou rodando: ${errorMessage(error)}`);
  }
}
