import { type ChildProcess, execFile, spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { chmod, mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { and, asc, count, eq, gte, isNotNull, or, sql } from "drizzle-orm";
import type { Delivery } from "../agents/deliver.ts";
import { CHECK_NAME } from "../agents/identity.ts";
import { NEOTERM_HOME } from "../config.ts";
import type { Core } from "../core.ts";
import { errorMessage } from "../db/client.ts";
import { reviewChecks, reviewFindings, reviewRounds, reviews } from "../db/schema.ts";
import { markedPidsByAgent, stopProcesses } from "../processes.ts";
import { turnEnv } from "../runner/claude.ts";
import { duration } from "../tui/format.ts";
import { type Expectation, getExpectation } from "./expectations.ts";

/*
 * A CHECAGEM DO PROJETO ANTES DO REVISOR. O projeto declara um comando num arquivo versionado
 * (CHECK_FILE), e o request_review o roda no commit pedido antes de abrir a rodada. A suíte vermelha
 * volta para o autor na hora, sem gastar uma rodada do revisor (pedido do azzolin-leader no
 * #highwaymen, 14/12/2026: o autor pedia revisão sem ter rodado a suíte até o fim).
 *
 * O COMANDO VEM DO COMMIT BASE, e não do revisado: o commit não pode afrouxar a própria trava. Sem o
 * arquivo na base (ou com ele em branco), nada muda: a rodada abre como antes.
 *
 * ONDE RODA. Numa worktree temporária no commit pedido (a pasta do autor não muda), pelo zsh de login
 * (o PATH do perfil), com o shebang do arquivo valendo (`exec "$0"`), num grupo de processos próprio e
 * com a marca checagem-<id> no ambiente. A saída inteira vai para CHECKS_DIR/<id>.log. No fim, em
 * qualquer desfecho, o grupo morre (SIGTERM, CHECK_STOP_GRACE_MS, SIGKILL), os processos com a marca
 * que saíram do grupo também, e a worktree é removida. Teto: CHECK_LIMIT_MS.
 *
 * O DESFECHO. Saída 0: a rodada é gravada com o pedido guardado na checagem, e o pedido ao revisor leva
 * o resultado (src/review/reviews.ts). Outra saída, ou o teto: a rodada não abre e não conta como
 * rodada sem aprovação; a recusa vai a quem pediu, que é acordado, e ao registro dos achados, como um
 * achado bloqueia da regra hw.testes.suite (a rotina semanal do azzolin-leader conta essa regra). A
 * próxima checagem que passa o dá como resolvido. Quando o neoterm não consegue rodar o comando (a
 * worktree não abre), quem pediu recebe o erro, sem achado.
 *
 * A FILA FICA NO BANCO, com teto próprio (CHECKS_AT_ONCE), separado do dos revisores: a checagem não
 * gasta o plano. Num restart, a checagem que rodava recomeça do zero, depois de o neoterm encerrar o
 * que sobrou dela e remover a worktree; a que começou CHECK_ATTEMPTS vezes não roda de novo.
 */

export const CHECK_FILE = ".neoterm/review-check.sh";
export const CHECKS_AT_ONCE = 2;
export const CHECK_ATTEMPTS = 3;
/** O teto de uma checagem (o pedido: 60 min). */
export const CHECK_LIMIT_MS = 60 * 60_000;
/** Depois do SIGTERM, quanto o grupo tem para sair: o `docker run` repassa o sinal ao contêiner e espera ele parar. */
export const CHECK_STOP_GRACE_MS = 10_000;
export const CHECKS_DIR = join(NEOTERM_HOME, "checks");
/** O fim da saída que vai ao autor e ao revisor. */
const TAIL_LINES = 40;
const TAIL_CHARS = 4000;
/** O comando inteiro vai ao revisor até este tamanho. */
const COMMAND_CHARS = 4000;

const run = promisify(execFile);

export type ReviewCheck = typeof reviewChecks.$inferSelect;
type Review = typeof reviews.$inferSelect;

/** O arquivo de checagem existe na base, mas não é um arquivo comum: a trava não some sem aviso. */
export class CheckFileProblem extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CheckFileProblem";
  }
}

/** O neoterm não conseguiu rodar a checagem (não é uma recusa do comando). */
class CheckNotRun extends Error {}

/** O nome de uma checagem: a marca (NEOTERM_AGENT) dos processos dela. Nenhum agente pode ter esse nome (CHECK_NAME). */
export function checkSlug(id: number): string {
  return `checagem-${id}`;
}

/** Onde fica a saída inteira de uma checagem. */
export function checkLog(id: number): string {
  return join(CHECKS_DIR, `${id}.log`);
}

/** O comando, como estava na base: é ele que roda. */
function checkScript(id: number): string {
  return join(CHECKS_DIR, `${id}.sh`);
}

/**
 * O comando de checagem do projeto no commit `base` (o SHA): o conteúdo de CHECK_FILE, ou undefined
 * sem ele, ou com ele em branco. Um link ou uma pasta nesse caminho é recusado (CheckFileProblem).
 */
export async function readCheckCommand(folder: string, base: string): Promise<string | undefined> {
  const { stdout } = await run("git", ["-C", folder, "ls-tree", base, "--", CHECK_FILE]);
  const entry = /^(\d+) (\w+) ([0-9a-f]+)\t/.exec(stdout);
  if (!entry) return undefined;
  if (entry[2] !== "blob" || entry[1] === "120000") {
    throw new CheckFileProblem(`o ${CHECK_FILE} da base ${base.slice(0, 7)} não é um arquivo comum (modo ${entry[1]}); a checagem precisa ser um arquivo`);
  }
  const { stdout: command } = await run("git", ["-C", folder, "cat-file", "blob", entry[3]!], { maxBuffer: 1024 * 1024 });
  return command.trim() ? command : undefined;
}

/** "na fila", "rodando", "passou", "recusada (saída 3)", "recusada (passou do teto)", "não rodou". */
export function checkOutcome(check: Pick<ReviewCheck, "status" | "exitCode" | "timedOut">): string {
  switch (check.status) {
    case "queued":
      return "na fila";
    case "running":
      return "rodando";
    case "passed":
      return "passou";
    case "failed":
      return check.timedOut ? "recusada (passou do teto)" : `recusada (saída ${check.exitCode})`;
    case "error":
      return "não rodou";
  }
}

/** Quanto a checagem levou; undefined se ela não terminou. */
export function checkDuration(check: Pick<ReviewCheck, "startedAt" | "finishedAt">): string | undefined {
  return check.startedAt && check.finishedAt ? duration(Math.max(check.finishedAt.getTime() - check.startedAt.getTime(), 0)) : undefined;
}

/** O que o pedido ao revisor diz da checagem que passou antes da rodada. */
export function passedCheckLines(check: ReviewCheck): string[] {
  const command = check.command.length > COMMAND_CHARS ? `${check.command.slice(0, COMMAND_CHARS)}\n… (cortado; o arquivo inteiro está em ${CHECK_FILE} na base)` : check.command.trimEnd();
  return [
    `A checagem do projeto rodou antes desta rodada e passou. Quem rodou foi o neoterm, não o autor: o ${CHECK_FILE} da base ${check.base}, numa worktree no commit ${check.commit}, saiu com 0 em ${checkDuration(check) ?? "?"}. O comando:`,
    "```sh",
    command,
    "```",
    "O fim da saída:",
    "```text",
    check.output?.trim() || "(sem saída)",
    "```",
    `A saída inteira: ${checkLog(check.id)}.`,
    "Use este resultado como evidência do que o comando acima roda: não o rode de novo só para confirmar que passa.",
  ];
}

/**
 * O que entra na conversa de quem pediu quando a checagem recusa o pedido ou não roda (a nota) e o
 * que o acorda (o chamado). `limitMs`: o teto com que ela rodou.
 */
export function checkDelivery(review: Review, expectation: Expectation, check: ReviewCheck, limitMs = CHECK_LIMIT_MS): Omit<Delivery, "withNote"> {
  const short = check.commit.slice(0, 7);
  const head = `Checagem da expectativa ${expectation.number} antes da rodada ${check.round}`;
  const again = `peça de novo com request_review (expectativa ${expectation.number}): a checagem roda de novo antes da rodada.`;
  let outcome: string;
  let noteText: string;
  let callText: string[];
  if (check.status === "failed") {
    outcome = checkOutcome(check);
    const what = check.timedOut ? `passou do teto de ${duration(limitMs)} e foi encerrado` : `saiu com ${check.exitCode} em ${checkDuration(check) ?? "?"}`;
    noteText = `${expectation.title} · commit ${short}. O ${CHECK_FILE} ${what}. A rodada ${check.round} não abriu.`;
    callText = [
      `A checagem do projeto recusou o pedido: o ${CHECK_FILE} da base ${check.base.slice(0, 7)}, numa worktree no commit ${check.commit}, ${what}. A rodada ${check.round} não abriu e não conta como rodada sem aprovação.`,
      "",
      "O fim da saída:",
      "```text",
      check.output?.trim() || "(sem saída)",
      "```",
      `A saída inteira: ${checkLog(check.id)}`,
      "",
      `Corrija e ${again}`,
    ];
  } else {
    outcome = "não rodou";
    noteText = `${expectation.title} · commit ${short}. A checagem não rodou: ${check.error ?? "motivo desconhecido"}. A rodada ${check.round} não abriu.`;
    callText = [
      `A checagem do projeto não rodou no commit ${check.commit}: ${check.error ?? "motivo desconhecido"}. A rodada ${check.round} não abriu e não conta como rodada sem aprovação.`,
      "",
      `Quando der, ${again} Se o erro voltar, avise a pessoa.`,
    ];
  }
  return {
    slug: review.agentSlug,
    agentId: review.agentId,
    conversationId: check.conversationId,
    from: "checagem",
    note: { title: `${head}: ${outcome}`, text: noteText },
    call: { title: `Checagem da revisão ${review.number} antes da rodada ${check.round}: ${outcome}`, text: callText.join("\n") },
    noteIsSummary: true,
    ...(check.readOnly ? { readOnly: true } : {}),
  };
}

/**
 * O fim de um texto de log: as últimas linhas, sem as cores do terminal e sem o que um \r reescreveu
 * (barras de progresso). `partial`: o texto começa no meio de uma linha, que fica de fora.
 */
export function tailOf(text: string, partial = false): string {
  let lines = text
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .split("\n")
    .map((line) => {
      const clean = line.replace(/\r+$/, "");
      return clean.slice(clean.lastIndexOf("\r") + 1);
    });
  if (partial) lines = lines.slice(1);
  while (lines.length > 0 && !lines.at(-1)!.trim()) lines.pop();
  let tail = lines.slice(-TAIL_LINES).join("\n");
  if (tail.length > TAIL_CHARS) {
    const cut = tail.slice(-TAIL_CHARS);
    tail = cut.includes("\n") ? cut.slice(cut.indexOf("\n") + 1) : cut;
  }
  return tail;
}

/** O fim do arquivo de log: só os últimos 64 KB são lidos. */
async function logTail(file: string): Promise<string> {
  const handle = await open(file, "r");
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, 64 * 1024);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    return tailOf(buffer.toString("utf8"), size > length);
  } finally {
    await handle.close();
  }
}

/** O ambiente do comando: o do motor, com a marca da checagem e a trava de push sem endereço (nada sobe). */
function checkEnv(id: number): NodeJS.ProcessEnv {
  return turnEnv({ agent: checkSlug(id) });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** O grupo ainda tem algum processo. */
function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Encerra um grupo de processos: SIGTERM, até `graceMs` para sair, e SIGKILL no que ficou. */
async function stopGroup(pgid: number, graceMs: number): Promise<void> {
  const signal = (name: NodeJS.Signals) => {
    try {
      process.kill(-pgid, name);
    } catch {
      // o grupo já acabou
    }
  };
  if (!groupAlive(pgid)) return;
  signal("SIGTERM");
  const deadline = Date.now() + graceMs;
  while (groupAlive(pgid) && Date.now() < deadline) await sleep(100);
  if (groupAlive(pgid)) signal("SIGKILL");
}

/**
 * O grupo que uma checagem deixou ao parar o motor ainda é dela: algum processo dele roda o comando
 * dela (o caminho do arquivo está na linha de comando) ou tem a marca dela. Um número de grupo
 * reaproveitado pelo sistema nunca é encerrado por engano.
 */
async function groupIsCheck(id: number, pgid: number): Promise<boolean> {
  const { stdout } = await run("ps", ["-A", "-ww", "-o", "pid=,pgid=,command="], { maxBuffer: 64 * 1024 * 1024, timeout: 10_000 });
  const members = stdout
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(\d+)\s(.*)$/.exec(line))
    .filter((match): match is RegExpExecArray => match !== null && Number(match[2]) === pgid);
  if (members.some((match) => match[3]!.includes(checkScript(id)))) return true;
  const marked = (await markedPidsByAgent()).get(checkSlug(id)) ?? [];
  return members.some((match) => marked.includes(Number(match[1])));
}

/**
 * Encerra os processos com a marca de uma checagem (de todas, sem `id`: ao ligar). Pega o que saiu do
 * grupo; os programas do sistema da Apple escondem o ambiente e só morrem com o grupo. Nunca lança.
 */
export async function stopCheckLeftovers(id?: number): Promise<void> {
  try {
    for (const [slug, pids] of await markedPidsByAgent()) {
      const number = CHECK_NAME.exec(slug)?.[1];
      if (number === undefined || (id !== undefined && Number(number) !== id)) continue;
      const stopped = await stopProcesses(slug, pids, CHECK_STOP_GRACE_MS);
      if (stopped.length === 0) continue;
      const many = stopped.length > 1;
      console.log(`checagem ${number}: ficaram ${stopped.length} ${many ? "processos" : "processo"} fora do grupo; encerrei (${many ? "pids" : "pid"} ${stopped.join(", ")})`);
    }
  } catch (error) {
    console.error(`checagens: não consegui conferir o que sobrou: ${errorMessage(error)}`);
  }
}

/** Remove a worktree de uma checagem. Nunca lança. */
async function removeWorktree(folder: string, worktree: string): Promise<void> {
  try {
    await run("git", ["-C", folder, "worktree", "remove", "--force", "--force", worktree]);
    return;
  } catch {
    // a pasta já não existe, ou o git não a conhece: apaga e limpa o registro do git
  }
  await rm(worktree, { recursive: true, force: true }).catch(() => {});
  await run("git", ["-C", folder, "worktree", "prune"]).catch(() => {});
}

/** Como o comando terminou. `exitCode`: a saída, ou 128 + o número do sinal que o matou. */
type Exit = { exitCode: number; timedOut: boolean };

/** As checagens: a fila, o despacho, o comando e o desfecho. Quem as pede é o request_review (src/review/reviews.ts). */
export class Checks {
  readonly #core: Core;
  readonly #deliver: (delivery: Delivery) => Promise<unknown>;
  readonly #opened: () => void;
  readonly #limitMs: number;
  /** As checagens que este motor está rodando, com o comando e o grupo de processos de cada uma. */
  readonly #active = new Map<number, { child?: ChildProcess; pgid?: number }>();
  #filling = false;
  #again = false;
  #stopped = false;

  constructor(
    core: Core,
    options: {
      deliver: (delivery: Delivery) => Promise<unknown>;
      /** Uma checagem passou e a rodada entrou na fila do revisor. */
      opened: () => void;
      /** O teto de uma checagem; sem isto, CHECK_LIMIT_MS (os testes encurtam). */
      limitMs?: number;
    },
  ) {
    this.#core = core;
    this.#deliver = options.deliver;
    this.#opened = options.opened;
    this.#limitMs = options.limitMs ?? CHECK_LIMIT_MS;
  }

  /** Quantas checagens estão na frente desta: as que rodam e as que estão na fila desde antes. */
  async ahead(check: ReviewCheck): Promise<number> {
    const [row] = await this.#core.db
      .select({ value: count() })
      .from(reviewChecks)
      .where(or(eq(reviewChecks.status, "running"), and(eq(reviewChecks.status, "queued"), sql`${reviewChecks.createdAt} < ${check.createdAt.getTime()}`)));
    return row?.value ?? 0;
  }

  /**
   * Ao ligar, antes da varredura: o que sobrou das checagens que rodavam é encerrado e a worktree
   * delas removida; elas voltam para a fila (ou não rodam mais, depois de CHECK_ATTEMPTS começos). A
   * recusa devida é entregue.
   */
  async recover(): Promise<void> {
    const { db, now } = this.#core;
    const running = await db
      .select({ check: reviewChecks, folder: reviews.folder })
      .from(reviewChecks)
      .innerJoin(reviews, eq(reviews.number, reviewChecks.reviewNumber))
      .where(eq(reviewChecks.status, "running"));
    for (const { check, folder } of running) {
      try {
        if (check.pgid && (await groupIsCheck(check.id, check.pgid))) await stopGroup(check.pgid, CHECK_STOP_GRACE_MS);
      } catch (error) {
        console.error(`checagem ${check.id}: não consegui conferir o grupo ${check.pgid}: ${errorMessage(error)}`);
      }
      if (check.worktree) await removeWorktree(folder, check.worktree);
    }
    // Nenhuma checagem roda ainda: o que tem a marca de uma sobrou do motor anterior.
    await stopCheckLeftovers();
    await db.batch([
      db
        .update(reviewChecks)
        .set({ status: "error", error: "o neoterm reiniciou no meio desta checagem vezes demais", finishedAt: now(), delivery: "owed", worktree: null, pgid: null })
        .where(and(eq(reviewChecks.status, "running"), gte(reviewChecks.attempts, CHECK_ATTEMPTS))),
      db.update(reviewChecks).set({ status: "queued", worktree: null, pgid: null }).where(eq(reviewChecks.status, "running")),
    ]);
    for (const owed of await db.select().from(reviewChecks).where(eq(reviewChecks.delivery, "owed")).orderBy(asc(reviewChecks.id))) {
      void this.#deliverCheck(owed);
    }
    this.kick();
  }

  /**
   * O motor está parando: o grupo de cada checagem recebe o SIGTERM, e ela fica para o próximo início,
   * que encerra o que não saiu. O motor não espera o comando sair.
   */
  stop(): void {
    this.#stopped = true;
    for (const { child, pgid } of this.#active.values()) {
      child?.unref();
      if (!pgid) continue;
      try {
        process.kill(-pgid, "SIGTERM");
      } catch {
        // já acabou
      }
    }
  }

  kick(): void {
    if (this.#stopped) return;
    if (this.#filling) {
      this.#again = true;
      return;
    }
    this.#filling = true;
    void this.#fill()
      .catch((error: unknown) => console.error(`checagens: ${errorMessage(error)}`))
      .finally(() => {
        this.#filling = false;
        if (this.#again) {
          this.#again = false;
          this.kick();
        }
      });
  }

  /** Começa checagens da fila até o teto, por ordem de chegada. */
  async #fill(): Promise<void> {
    const { db, bus, now } = this.#core;
    while (!this.#stopped && this.#active.size < CHECKS_AT_ONCE) {
      const [next] = await db.select().from(reviewChecks).where(eq(reviewChecks.status, "queued")).orderBy(asc(reviewChecks.createdAt), asc(reviewChecks.id)).limit(1);
      if (!next) return;
      const [claimed] = await db
        .update(reviewChecks)
        .set({ status: "running", attempts: sql`${reviewChecks.attempts} + 1`, startedAt: now() })
        .where(and(eq(reviewChecks.id, next.id), eq(reviewChecks.status, "queued")))
        .returning();
      if (!claimed) continue;
      bus.changed("reviews");
      this.#active.set(claimed.id, {});
      void this.#run(claimed)
        // Parando, a checagem fica "running": o próximo início a recomeça.
        .catch((error: unknown) => (this.#stopped ? undefined : this.#finish(claimed, { error: errorMessage(error) })))
        .catch((error: unknown) => console.error(`checagem ${claimed.id}: ${errorMessage(error)}`))
        .finally(() => {
          this.#active.delete(claimed.id);
          this.kick();
        });
    }
  }

  /** Uma checagem, do comando ao desfecho. */
  async #run(check: ReviewCheck): Promise<void> {
    if (check.attempts > CHECK_ATTEMPTS) {
      await this.#finish(check, { error: `a checagem começou ${check.attempts} vezes sem terminar` });
      return;
    }
    const [review] = await this.#core.db.select().from(reviews).where(eq(reviews.number, check.reviewNumber));
    if (!review) return;
    const exit = await this.#execute(check, review);
    if (exit) await this.#finish(check, { exit });
  }

  /** Roda o comando numa worktree no commit pedido; no fim, encerra o que sobrou e remove a worktree. undefined: o motor está parando. */
  async #execute(check: ReviewCheck, review: Review): Promise<Exit | undefined> {
    const { db } = this.#core;
    await mkdir(CHECKS_DIR, { recursive: true });
    const script = checkScript(check.id);
    await writeFile(script, check.command);
    await chmod(script, 0o755);
    const worktree = await mkdtemp(join(tmpdir(), `neoterm-checagem-${check.id}-`));
    // Antes de abrir: se o motor cair no meio, o próximo início sabe o que remover.
    await db.update(reviewChecks).set({ worktree }).where(eq(reviewChecks.id, check.id));
    try {
      await run("git", ["-C", review.folder, "worktree", "add", "--detach", worktree, check.commit]);
    } catch (error) {
      await removeWorktree(review.folder, worktree);
      const detail = (error as { stderr?: string }).stderr?.trim() || errorMessage(error);
      throw new CheckNotRun(`a worktree no commit ${check.commit.slice(0, 7)} não abriu (${detail.split("\n").at(-1)})`);
    }
    let exit: Exit | undefined;
    let pgid: number | undefined;
    try {
      const fd = openSync(checkLog(check.id), "w");
      let child;
      try {
        // O zsh de login lê o perfil (o PATH); o exec deixa o shebang do arquivo valer (sem ele, o sh).
        child = spawn("/bin/zsh", ["-l", "-c", 'exec "$0"', script], { cwd: worktree, env: checkEnv(check.id), detached: true, stdio: ["ignore", fd, fd] });
      } finally {
        closeSync(fd);
      }
      pgid = child.pid;
      this.#active.set(check.id, { child, ...(pgid ? { pgid } : {}) });
      if (pgid) {
        await db.update(reviewChecks).set({ pgid }).where(eq(reviewChecks.id, check.id));
      }
      exit = await this.#wait(child, pgid);
    } finally {
      // Parando, o motor não limpa nada: o próximo início encerra o que sobrou e remove a worktree.
      if (!this.#stopped) {
        if (pgid) await stopGroup(pgid, CHECK_STOP_GRACE_MS);
        await stopCheckLeftovers(check.id);
        await removeWorktree(review.folder, worktree);
      }
    }
    return this.#stopped ? undefined : exit;
  }

  /** Espera o comando sair, com o teto: passou dele, o grupo inteiro é encerrado. */
  #wait(child: ReturnType<typeof spawn>, pgid: number | undefined): Promise<Exit> {
    return new Promise((resolve, reject) => {
      let timedOut = false;
      const limit = setTimeout(() => {
        timedOut = true;
        if (pgid) void stopGroup(pgid, CHECK_STOP_GRACE_MS);
      }, this.#limitMs);
      // Quem segura o motor é o comando; o teto sozinho, não (parando, o motor não espera).
      limit.unref();
      child.once("error", (error) => {
        clearTimeout(limit);
        reject(new CheckNotRun(`o comando não começou (${error.message})`));
      });
      child.once("exit", (code, signal) => {
        clearTimeout(limit);
        const killed = signal ? 128 + (constants.signals[signal] ?? 0) : 1;
        resolve({ exitCode: code ?? killed, timedOut });
      });
    });
  }

  /**
   * O desfecho. Passou: a rodada entra na fila do revisor, no mesmo lote que marca a checagem e
   * resolve as recusas anteriores da revisão. Falhou, ou não rodou: a recusa fica devida a quem pediu,
   * e a falha (não o erro) vai para o registro dos achados, no mesmo lote.
   */
  async #finish(check: ReviewCheck, result: { exit: Exit } | { error: string }): Promise<void> {
    const { db, bus, now } = this.#core;
    const at = now();
    const exit = "exit" in result ? result.exit : undefined;
    const output = exit ? await logTail(checkLog(check.id)).catch(() => "") : null;
    const running = and(eq(reviewChecks.id, check.id), eq(reviewChecks.status, "running"));
    if (exit && exit.exitCode === 0 && !exit.timedOut) {
      const [marked] = await db.batch([
        db.update(reviewChecks).set({ status: "passed", exitCode: 0, output, finishedAt: at, worktree: null, pgid: null }).where(running).returning(),
        db.insert(reviewRounds).values({
          reviewNumber: check.reviewNumber,
          round: check.round,
          expectationVersion: check.expectationVersion,
          commit: check.commit,
          base: check.base,
          request: check.request,
          tested: check.tested,
          conversationId: check.conversationId,
          readOnly: check.readOnly,
        }),
        db
          .update(reviewFindings)
          .set({ status: "resolved", closedRound: check.round, closedAt: at })
          .where(and(eq(reviewFindings.reviewNumber, check.reviewNumber), isNotNull(reviewFindings.checkId), eq(reviewFindings.status, "open"))),
      ]);
      if ((marked as ReviewCheck[]).length > 0) {
        bus.changed("reviews");
        this.#opened();
      }
      return;
    }
    const finished = exit
      ? { status: "failed" as const, exitCode: exit.exitCode, timedOut: exit.timedOut, output }
      : { status: "error" as const, error: "error" in result ? result.error : null };
    const done = { ...check, ...finished, finishedAt: at, delivery: "owed" as const, worktree: null, pgid: null };
    const [updated] = await db.batch([
      db.update(reviewChecks).set({ ...finished, finishedAt: at, delivery: "owed", worktree: null, pgid: null }).where(running).returning(),
      ...(exit
        ? [
            db
              .insert(reviewFindings)
              .values({
                reviewNumber: check.reviewNumber,
                findingId: checkSlug(check.id),
                checkId: check.id,
                level: "bloqueia",
                angle: "testes",
                rule: "hw.testes.suite",
                location: CHECK_FILE,
                text: exit.timedOut
                  ? `A checagem do projeto passou do teto de ${duration(this.#limitMs)} no commit ${check.commit.slice(0, 7)} e foi encerrada; o pedido de revisão foi recusado.`
                  : `A checagem do projeto saiu com ${exit.exitCode} no commit ${check.commit.slice(0, 7)} (em ${checkDuration(done) ?? "?"}); o pedido de revisão foi recusado.`,
                evidence: `${(output ?? "").split("\n").slice(-12).join("\n")}\n\nA saída inteira: ${checkLog(check.id)}`.trim(),
                firstRound: check.round,
                lastRound: check.round,
                foundAt: at,
              })
              .onConflictDoNothing(),
          ]
        : []),
    ]);
    const owed = (updated as ReviewCheck[])[0];
    if (!owed) return;
    bus.changed("reviews");
    void this.#deliverCheck(owed);
  }

  /** A nota e a marca de entregue vão juntas; se a entrega falhar, fica devida para o próximo início. */
  async #deliverCheck(check: ReviewCheck): Promise<void> {
    const { db } = this.#core;
    try {
      const [review] = await db.select().from(reviews).where(eq(reviews.number, check.reviewNumber));
      if (!review) return;
      const { expectation } = await getExpectation(db, review.expectationNumber);
      const markDelivered = db
        .update(reviewChecks)
        .set({ delivery: "done" })
        .where(and(eq(reviewChecks.id, check.id), eq(reviewChecks.delivery, "owed")));
      await this.#deliver({ ...checkDelivery(review, expectation, check, this.#limitMs), withNote: markDelivered });
      await markDelivered;
    } catch (error) {
      console.error(`checagem ${check.id}: não entreguei a recusa: ${errorMessage(error)}`);
    }
  }
}
