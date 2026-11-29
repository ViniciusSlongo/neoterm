import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { makeAgent, makeFolder, ROOT, setScript, startNeoterm, type TestNeoterm } from "./harness.ts";

const { expectations, reviewRounds, reviews, attention } = await import("../src/db/schema.ts");
const { ensureAgentRow, mainConversation } = await import("../src/store/conversations.ts");
const { checkPush, pushGateEnv, pushGateWorks } = await import("../src/runner/push-gate.ts");
const { and, eq, isNull } = await import("drizzle-orm");

/*
 * A trava de push dos agentes, com git de verdade: o agente (o Claude falso, pela diretiva !sh) roda o
 * git com o ambiente que o motor dá aos processos de agente; a pessoa roda direto, sem ele.
 */

let t: TestNeoterm;
let repo: string;
let remote: string;
before(async () => {
  t = await startNeoterm();
  repo = realpathSync(makeFolder("trava-projeto"));
  person("init", "-q", "-b", "main");
  person("config", "user.name", "agente");
  person("config", "user.email", "agente@neoterm");
  writeFileSync(join(repo, "app.ts"), "export const x = 1;\n");
  person("add", "-A");
  person("commit", "-q", "-m", "base");
  remote = join(ROOT, "remotos", "trava.git");
  mkdirSync(remote, { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  person("remote", "add", "origin", remote);
  await makeAgent("dev", { folders: [repo] });
});
after(() => t.close());

/** O git da pessoa: sem NEOTERM_AGENT nem a trava (o harness tira as duas do ambiente). */
function person(...args: string[]): string {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
}

/** Um commit novo, feito pela pessoa. */
let counter = 1;
function commit(message: string): string {
  writeFileSync(join(repo, "app.ts"), `export const x = ${++counter};\n`);
  person("commit", "-q", "-am", message);
  return person("rev-parse", "HEAD");
}

/** Onde uma ref está no remoto; undefined se não existe. */
function remoteRef(ref: string): string | undefined {
  const result = spawnSync("git", ["--git-dir", remote, "rev-parse", "--verify", "--quiet", ref], { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

/** O agente roda um comando no shell, num turno dele; devolve o que a diretiva !sh respondeu. */
async function agentRuns(command: string): Promise<string> {
  setScript({ dev: `!sh ${command}` });
  return (await t.neoterm.chat("dev", "roda")).text;
}

/** Uma revisão com uma rodada terminada, gravada direto no banco: aprovada, ou com mudanças. */
async function reviewed(sha: string, verdictStatus: "aprovado" | "mudancas" = "aprovado") {
  const agent = await ensureAgentRow(t.db, "dev");
  const conversation = await mainConversation(t.db, agent.id);
  const [expectation] = await t.db.insert(expectations).values({ title: `tarefa ${sha.slice(0, 7)}`, folder: repo, agentId: agent.id, agentSlug: "dev" }).returning();
  const [review] = await t.db
    .insert(reviews)
    .values({ expectationNumber: expectation!.number, agentId: agent.id, agentSlug: "dev", folder: repo, sessionId: crypto.randomUUID() })
    .returning();
  await t.db.insert(reviewRounds).values({
    reviewNumber: review!.number,
    round: 1,
    expectationVersion: 1,
    commit: sha,
    base: sha,
    request: "x",
    tested: "y",
    conversationId: conversation.id,
    status: "done",
    verdictStatus,
    finishedAt: new Date(),
  });
  return { expectation: expectation!.number, review: review!.number };
}

/** Mais uma rodada de uma revisão: com veredito, sem veredito (falhou) ou ainda rodando. */
async function addRound(review: number, round: number, sha: string, outcome: "aprovado" | "mudancas" | "failed" | "running", finishedAt: Date) {
  const agent = await ensureAgentRow(t.db, "dev");
  const conversation = await mainConversation(t.db, agent.id);
  await t.db.insert(reviewRounds).values({
    reviewNumber: review,
    round,
    expectationVersion: 1,
    commit: sha,
    base: sha,
    request: "x",
    tested: "y",
    conversationId: conversation.id,
    status: outcome === "failed" || outcome === "running" ? outcome : "done",
    ...(outcome === "aprovado" || outcome === "mudancas" ? { verdictStatus: outcome } : {}),
    ...(outcome === "running" ? {} : { finishedAt }),
  });
}

function writeHook(path: string, body: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

/** A configuração local e os hooks do repositório: o que a trava não pode mudar. */
function repoState(): string {
  const hooks = join(repo, ".git", "hooks");
  const files = readdirSync(hooks)
    .sort()
    .map((name) => `${name}\n${readFileSync(join(hooks, name), "utf8")}`);
  return [person("config", "--local", "--list"), ...files].join("\n---\n");
}

describe("a trava de push dos agentes", () => {
  it("processo de agente: commit sem revisão aprovada não sobe, e a recusa diz o que fazer", async () => {
    const head = person("rev-parse", "HEAD");
    await reviewed(head, "mudancas");
    const out = await agentRuns("git push origin HEAD:refs/heads/main");
    assert.match(out, /^\[sh 1\] /);
    assert.ok(out.includes("neoterm: push recusado. Processo de agente só sobe pelo git o commit aprovado numa revisão do neoterm."), out);
    assert.ok(out.includes(`- refs/heads/main (HEAD), commit ${head.slice(0, 7)}: sem revisão aprovada`), out);
    assert.ok(out.includes("Peça a revisão com request_review e suba o commit aprovado sem mudar o SHA"), out);
    assert.ok(out.includes("o push manual dela passa"), out);
    assert.equal(remoteRef("refs/heads/main"), undefined, "o remoto não mudou");
  });

  it("o commit aprovado sobe, uma tag anotada nele também, e apagar um ramo remoto passa", async () => {
    const head = person("rev-parse", "HEAD");
    await reviewed(head);
    assert.match(await agentRuns("git push origin HEAD:refs/heads/main"), /^\[sh 0\]/);
    assert.equal(remoteRef("refs/heads/main"), head);
    person("tag", "-a", "v1", "-m", "versão 1");
    assert.match(await agentRuns("git push origin v1"), /^\[sh 0\]/);
    assert.equal(remoteRef("refs/tags/v1^{commit}"), head);
    // Um ramo que a pessoa subiu com um commit sem revisão: o agente o apaga.
    const loose = commit("solto");
    person("push", "-q", "origin", "HEAD:refs/heads/solto");
    assert.equal(remoteRef("refs/heads/solto"), loose);
    assert.match(await agentRuns("git push origin :refs/heads/solto"), /^\[sh 0\]/);
    assert.equal(remoteRef("refs/heads/solto"), undefined);
    // E o commit novo, sem revisão, não sobe: o remoto fica no aprovado.
    assert.match(await agentRuns("git push origin HEAD:refs/heads/main"), /^\[sh 1\] .*push recusado/s);
    assert.equal(remoteRef("refs/heads/main"), head);
  });

  it("o push da pessoa passa sem revisão aprovada", () => {
    const head = person("rev-parse", "HEAD");
    person("push", "-q", "origin", "HEAD:refs/heads/main");
    assert.equal(remoteRef("refs/heads/main"), head);
  });

  it("os hooks do repositório continuam rodando nos processos de agente, e nada muda no repositório", async () => {
    const marks = join(ROOT, "marcas-padrao.txt");
    writeHook(join(repo, ".git", "hooks", "pre-commit"), `echo pre-commit >> '${marks}'`);
    writeHook(join(repo, ".git", "hooks", "pre-push"), `echo "pre-push $1" >> '${marks}'\ncat >> '${marks}'`);
    let state = repoState();
    // Commit e push do agente: o pre-commit roda; a trava recusa (sem revisão) e o pre-push do repositório roda também.
    const out = await agentRuns("echo um >> f.txt && git add f.txt && git commit -qm um && git push origin HEAD:refs/heads/main");
    assert.match(out, /^\[sh 1\] .*push recusado/s);
    const head = person("rev-parse", "HEAD");
    let written = readFileSync(marks, "utf8");
    assert.ok(written.includes("pre-commit\n"), written);
    assert.ok(written.includes(`pre-push origin\nHEAD ${head} refs/heads/main `), written);
    assert.equal(repoState(), state, "a configuração e os hooks do repositório ficaram iguais");
    // Aprovado, sobe, e o pre-push do repositório recebe a linha.
    await reviewed(head);
    writeFileSync(marks, "");
    assert.match(await agentRuns("git push origin HEAD:refs/heads/main"), /^\[sh 0\]/);
    assert.equal(remoteRef("refs/heads/main"), head);
    assert.ok(readFileSync(marks, "utf8").startsWith(`pre-push origin\nHEAD ${head} refs/heads/main `));
    // A recusa do hook do repositório continua recusando, mesmo com o commit aprovado.
    const next = commit("dois");
    await reviewed(next);
    writeHook(join(repo, ".git", "hooks", "pre-push"), "echo 'o hook do repositório recusa' >&2\nexit 1");
    state = repoState();
    written = await agentRuns("git push origin HEAD:refs/heads/main");
    assert.match(written, /^\[sh 1\] .*o hook do repositório recusa/s);
    assert.ok(!written.includes("neoterm: push recusado"), "a trava deixou passar; quem recusou foi o hook do repositório");
    assert.equal(remoteRef("refs/heads/main"), head);
    assert.equal(repoState(), state);
  });

  it("com o core.hooksPath do repositório, os hooks de lá rodam também", async () => {
    const marks = join(ROOT, "marcas-hookspath.txt");
    person("config", "core.hooksPath", ".githooks");
    writeHook(join(repo, ".githooks", "pre-push"), `echo "githooks $1" >> '${marks}'\ncat >> '${marks}'`);
    const state = repoState();
    const head = person("rev-parse", "HEAD");
    assert.match(await agentRuns("git push origin HEAD:refs/heads/main"), /^\[sh 0\]/);
    assert.equal(remoteRef("refs/heads/main"), head);
    assert.ok(readFileSync(marks, "utf8").startsWith(`githooks origin\nHEAD ${head} refs/heads/main `));
    assert.equal(repoState(), state);
  });

  it("sem o motor respondendo, nada sobe (fechado); sem saber onde ele está (o revisor), também não", async () => {
    const closed = await new Promise<number>((resolve) => {
      const server = createServer().listen(0, "127.0.0.1", () => {
        const { port } = server.address() as { port: number };
        server.close(() => resolve(port));
      });
    });
    const head = commit("três");
    await reviewed(head);
    const env = { ...process.env, NEOTERM_AGENT: "dev@teste", ...pushGateEnv(process.env, `http://127.0.0.1:${closed}`) };
    const push = spawnSync("git", ["-C", repo, "push", "origin", "HEAD:refs/heads/main"], { env, encoding: "utf8" });
    assert.notEqual(push.status, 0);
    assert.match(push.stderr, /não deu para conferir \(o motor não respondeu: /);
    assert.match(push.stderr, /O motor do neoterm não confirmou a aprovação; sem confirmação, nada sobe\./);
    assert.notEqual(remoteRef("refs/heads/main"), head);
    const lines = `HEAD ${head} refs/heads/main ${"0".repeat(40)}\n`;
    const blind = await checkPush({ lines, motor: "", agent: "revisor-1@teste", cwd: repo });
    assert.equal(blind.ok, false);
    assert.match(blind.message, /não deu para conferir \(este processo não sabe onde está o motor\)/);
    // Fora de um processo de agente, a trava não confere nada.
    assert.deepEqual(await checkPush({ lines, motor: "", agent: undefined, cwd: repo }), { ok: true, message: "" });
  });

  it("o ambiente do agente soma a trava às configurações que já existirem", () => {
    const env = pushGateEnv({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.autocrlf", GIT_CONFIG_VALUE_0: "false" }, "http://127.0.0.1:1");
    assert.equal(env.GIT_CONFIG_COUNT, "3");
    assert.equal(env.GIT_CONFIG_KEY_0, undefined, "a entrada que já existia fica como estava");
    assert.equal(env.GIT_CONFIG_KEY_1, "hook.neoterm-push-gate.command");
    assert.match(env.GIT_CONFIG_VALUE_1!, /^'.+' '.+\/bin\/push-gate\.js' 'http:\/\/127\.0\.0\.1:1'$/);
    assert.equal(env.GIT_CONFIG_KEY_2, "hook.neoterm-push-gate.event");
    assert.equal(env.GIT_CONFIG_VALUE_2, "pre-push");
    assert.equal(pushGateEnv({ GIT_CONFIG_COUNT: "x" }, "").GIT_CONFIG_COUNT, "2");
  });
});

describe("o registro do commit aprovado", () => {
  it("GET /reviews/approved/<sha>: 200 para o aprovado, 404 para o resto, 400 para o que não é SHA completo", async () => {
    const approved = commit("aprovado");
    const { expectation, review } = await reviewed(approved);
    const yes = await t.api<Record<string, unknown>>(`/reviews/approved/${approved}`);
    assert.equal(yes.status, 200);
    assert.deepEqual(
      { ...yes.body, approvedAt: typeof yes.body.approvedAt },
      { approved: true, review, round: 1, expectation, title: `tarefa ${approved.slice(0, 7)}`, agent: "dev", folder: repo, approvedAt: "string" },
    );
    const changes = commit("mudanças");
    await reviewed(changes, "mudancas");
    assert.deepEqual(await t.api(`/reviews/approved/${changes}`), { status: 404, body: { approved: false } });
    assert.equal((await t.api(`/reviews/approved/${commit("nunca revisado")}`)).status, 404);
    assert.equal((await t.api(`/reviews/approved/${approved.slice(0, 12)}`)).status, 400);
    assert.equal((await t.api(`/reviews/approved/${approved.toUpperCase()}`)).status, 400);
  });
});

describe("o veredito mais recente do commit", () => {
  it("aprovado e depois com mudanças não sobe; uma rodada depois que falhou, ou que ainda roda, não tira a aprovação", async () => {
    const head = commit("revisto duas vezes");
    const { review } = await reviewed(head);
    const at = (minutes: number) => new Date(Date.now() + minutes * 60_000);
    await addRound(review, 2, head, "mudancas", at(1));
    assert.deepEqual(await t.api(`/reviews/approved/${head}`), { status: 404, body: { approved: false } });
    const refused = await agentRuns("git push origin HEAD:refs/heads/main");
    assert.ok(refused.startsWith("[sh 1] ") && refused.includes(`commit ${head.slice(0, 7)}: sem revisão aprovada`), refused);
    assert.notEqual(remoteRef("refs/heads/main"), head);
    // Aprovado de novo na rodada 3; a 4 falhou e a 5 ainda roda: vale a 3.
    await addRound(review, 3, head, "aprovado", at(2));
    await addRound(review, 4, head, "failed", at(3));
    await addRound(review, 5, head, "running", at(4));
    const approved = await t.api<Record<string, unknown>>(`/reviews/approved/${head}`);
    assert.equal(approved.status, 200);
    assert.equal(approved.body.round, 3);
    assert.match(await agentRuns("git push origin HEAD:refs/heads/main"), /^\[sh 0\]/);
    assert.equal(remoteRef("refs/heads/main"), head);
    // A rodada que "roda" é só do teste: sai, para nenhum revisor tentar rodá-la.
    await t.db.delete(reviewRounds).where(and(eq(reviewRounds.reviewNumber, review), eq(reviewRounds.round, 5)));
  });
});

describe("o git que não roda a trava", () => {
  it("o git desta máquina roda o hook da configuração; um git que não roda é reconhecido", async () => {
    assert.equal(await pushGateWorks(), true);
    // Sem o comando hook; e com ele, mas sem os hooks da configuração (só o da pasta de hooks).
    const old = join(ROOT, "git-antigo");
    writeHook(join(old, "git"), 'case "$1" in init) exit 0 ;; hook) echo "git: \'hook\' is not a git command" >&2; exit 1 ;; esac\nexit 0');
    assert.equal(await pushGateWorks({ ...process.env, PATH: old }), false);
    const partial = join(ROOT, "git-sem-hook-da-configuracao");
    writeHook(join(partial, "git"), 'case "$1" in hook) echo "hook from hookdir" ;; esac\nexit 0');
    assert.equal(await pushGateWorks({ ...process.env, PATH: partial }), false);
  });

  it("ao ligar, sem a trava valendo, o motor avisa em precisa de você; com ela, fecha o aviso", async () => {
    const open = () => t.db.select().from(attention).where(and(eq(attention.kind, "push_gate_off"), isNull(attention.resolvedAt)));
    await t.neoterm.checkPushGate(async () => false);
    const [item] = await open();
    assert.match(item?.text ?? "", /^A trava de push dos agentes não está valendo: o git desta máquina não roda hooks pela configuração/);
    await t.neoterm.checkPushGate(async () => true);
    assert.equal((await open()).length, 0);
  });
});
