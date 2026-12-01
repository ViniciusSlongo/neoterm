import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import { render } from "ink-testing-library";
import { createElement as h } from "react";
import { argOf, CLAUDE_HOME, FAKE_STATE, fakeCalls, makeAgent, setScript, startNeoterm, type TestNeoterm, waitFor } from "./harness.ts";
import { answer, call, EXPECTATION, projectRepo, skillsRepo, verdict } from "./review-helpers.ts";

const { ACCOUNTS_DIR, readSettings, writeSettings } = await import("../src/config.ts");
const { accountDir, removeAccount, sharedSessions } = await import("../src/accounts.ts");
const { consults, followups, reviewRounds, reviews } = await import("../src/db/schema.ts");
const { App } = await import("../src/tui/app.ts");
const { httpApi } = await import("../src/tui/api.ts");
const { and, eq } = await import("drizzle-orm");

/*
 * As contas do Claude: entrar com mais de uma, trocar, e tudo continua. O Claude falso guarda o login
 * de cada conta na pasta dela e registra a pasta de configuração (CLAUDE_CONFIG_DIR) de cada chamada.
 */

const MAIN = fileURLToPath(new URL("../src/cli/main.ts", import.meta.url));
let t: TestNeoterm;
let port = "";
let settings: Awaited<ReturnType<typeof readSettings>>;
before(async () => {
  t = await startNeoterm({ askWaitMs: 2500 });
  port = new URL(t.base).port;
  settings = await readSettings();
  await writeSettings({ ...settings, skills: skillsRepo() });
  for (const slug of ["ana", "beto", "caio"]) await makeAgent(slug, {});
});
after(async () => {
  await writeSettings(settings);
  await t.close();
});

/**
 * O neoterm no terminal, falando com o motor deste teste (ou com uma porta fechada, para o motor
 * desligado). Assíncrono: o motor roda neste mesmo processo e precisa responder enquanto isso.
 */
function cli(args: string[], env: Record<string, string> = {}): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [MAIN, ...args], { env: { ...process.env, NO_COLOR: "1", NEOTERM_PORT: port, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code, out });
    });
  });
}

/** Uma porta onde ninguém atende: o motor "desligado". */
async function closedPort(): Promise<string> {
  return new Promise((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const { port: free } = server.address() as { port: number };
      server.close(() => resolve(String(free)));
    });
  });
}

const lastCall = (agent: string) => fakeCalls().filter((entry) => entry.agent === agent).at(-1)!;
type Message = { author: string; text: string };
const messagesOf = async (slug: string) => (await t.api<{ messages: Message[] }>(`/agents/${slug}/messages?limit=200`)).body.messages;
const use = (name: string) => t.api<{ account?: { name: string }; error?: string }>("/accounts/use", { body: { name } });
type View = { name: string; active: boolean; loggedIn: boolean; plan: string | null; usage: { fiveHour?: { utilization: number } } | null };
const accounts = async () => (await t.api<{ accounts: View[] }>("/accounts")).body.accounts;
const idle = () => waitFor(() => t.neoterm.core.engine.running.length === 0, 20_000);

/** O aviso de limite do Claude Code, com a renovação daqui a uma hora. */
const LIMIT_RESET = new Date(Math.floor((Date.now() + 60 * 60_000) / 60_000) * 60_000);
const LIMIT = `You've hit your 5-hour limit · resets ${new Intl.DateTimeFormat("en-US", { timeZone: "America/Sao_Paulo", hour: "numeric", minute: "2-digit", hour12: true })
  .format(LIMIT_RESET)
  .replace(/[\s ]?([AP]M)/i, (_, half: string) => half.toLowerCase())} (America/Sao_Paulo)`;

describe("entrar com mais uma conta", () => {
  it("account add cria a pasta com o link para as sessões da principal, abre o login dela e diz o plano", async () => {
    const first = await cli(["account", "add", "conta2"]);
    assert.equal(first.code, 0, first.out);
    assert.match(first.out, /Abrindo o login do Claude para conta2\. Entre com a outra conta no navegador\./);
    assert.match(first.out, /✓ conta2 conectada · plano pro/);
    assert.ok(!/@|x@y\.z/.test(first.out), "sem o e-mail");
    const link = join(accountDir("conta2"), "projects");
    assert.ok(lstatSync(link).isSymbolicLink());
    assert.equal(readlinkSync(link), join(CLAUDE_HOME, "projects"));
    assert.equal(sharedSessions(), join(CLAUDE_HOME, "projects"));
    // Já com login: não abre o login de novo.
    const again = await cli(["account", "add", "conta2"]);
    assert.equal(again.code, 0, again.out);
    assert.doesNotMatch(again.out, /Abrindo o login/);
    assert.match(again.out, /✓ conta2 conectada · plano pro/);
  });

  it("login que não termina: diz que não conectou e que é só rodar de novo", async () => {
    const result = await cli(["account", "add", "conta3"], { FAKE_LOGIN_FAILS: "1" });
    assert.equal(result.code, 1);
    assert.match(result.out, /conta3 não conectou\. Rode neoterm account add conta3 de novo para tentar outra vez\./);
    assert.ok(existsSync(accountDir("conta3")), "a pasta fica, para a próxima tentativa");
  });

  it("recusa nome inválido", async () => {
    for (const [name, message] of [
      ["principal", /"principal" é a conta de sempre, que já existe/],
      ["Conta2", /"Conta2" não serve de nome: use letras minúsculas, números e hífen, como conta2/],
      ["conta 2", /"conta 2" não serve de nome/],
    ] as const) {
      const result = await cli(["account", "add", name]);
      assert.equal(result.code, 1, name);
      assert.match(result.out, message);
    }
    // O disco do Mac não diferencia maiúsculas: confere pelo nome de verdade das pastas.
    assert.deepEqual(readdirSync(ACCOUNTS_DIR).sort(), ["conta2", "conta3"]);
  });

  it("account list e GET /accounts mostram as contas, a em uso, o login e o plano", async () => {
    assert.deepEqual(
      (await accounts()).map((account) => [account.name, account.active, account.loggedIn, account.plan]),
      [
        ["principal", true, true, "pro"],
        ["conta2", false, true, "pro"],
        ["conta3", false, false, null],
      ],
    );
    const listed = await cli(["account", "list"]);
    assert.equal(listed.code, 0, listed.out);
    // Nenhum turno rodou ainda: sem o uso do plano (o teste do uso por conta confere a linha com ele).
    assert.match(listed.out, /● principal\s+plano pro · em uso\n/);
    assert.match(listed.out, /○ conta2\s+plano pro/);
    assert.match(listed.out, /○ conta3\s+sem login/);
  });
});

describe("trocar de conta", () => {
  let session = "";

  it("os turnos rodam na conta em uso, e o próximo turno de cada agente retoma a mesma sessão", async () => {
    setScript({ ana: ["primeira resposta, na principal", "segunda resposta, na conta2"] });
    await t.neoterm.chat("ana", "oi");
    const before = lastCall("ana");
    assert.equal(before.configDir, null, "na principal, sem CLAUDE_CONFIG_DIR");
    session = argOf(before, "--session-id") ?? argOf(before, "--resume")!;
    assert.ok(session);

    const switched = await use("conta2");
    assert.equal(switched.status, 200, JSON.stringify(switched.body));
    assert.equal((await readSettings()).account, "conta2");
    await t.neoterm.chat("ana", "continua?");
    const after = lastCall("ana");
    assert.equal(after.configDir, accountDir("conta2"));
    assert.equal(argOf(after, "--resume"), session, "a mesma sessão");
    assert.match(after.system, /Você é o agente ana de teste\./, "o mesmo AGENT.md");
    assert.match((await messagesOf("ana")).at(-1)?.text ?? "", /segunda resposta, na conta2/);
  });

  it("a consulta entre agentes e o revisor também rodam na conta em uso", async () => {
    setScript({ ana: `!mcp ask_agent ${JSON.stringify({ agent: "beto", question: "tudo certo?" })}`, beto: "tudo certo" });
    await t.neoterm.chat("ana", "pergunta ao beto");
    assert.equal(lastCall("beto").configDir, accountDir("conta2"));

    const project = projectRepo("projeto-contas");
    setScript({ caio: call("register_expectation", { title: "conta do revisor", folder: project.folder, text: EXPECTATION }) });
    const expectation = Number(/Expectativa (\d+) registrada/.exec((await t.neoterm.chat("caio", "registra")).text)![1]);
    const commit = project.commit("muda");
    setScript({ caio: [call("request_review", { expectation, commit, base: project.base, request: "x", tested: "y" }), "caio leu"], revisor: answer(verdict(commit, 1)) });
    await t.neoterm.chat("caio", "pede a revisão");
    await waitFor(async () => (await messagesOf("caio")).at(-1)?.text === "caio leu", 15_000);
    assert.equal(fakeCalls().filter((entry) => entry.agent === "revisor").at(-1)?.configDir, accountDir("conta2"));
    await idle();
  });

  it("conta sem login ou que não existe é recusada; principal volta ao de sempre", async () => {
    const noLogin = await use("conta3");
    assert.equal(noLogin.status, 422);
    assert.equal(noLogin.body.error, "conta3 está sem login: rode neoterm account add conta3 num terminal");
    const missing = await use("nao-existe");
    assert.equal(missing.status, 422);
    assert.equal(missing.body.error, "não existe a conta nao-existe: rode neoterm account add nao-existe num terminal");
    assert.equal((await readSettings()).account, "conta2", "a recusa não troca");

    const back = await cli(["account", "use", "principal"]);
    assert.equal(back.code, 0, back.out);
    assert.match(back.out, /os próximos turnos rodam na conta principal/);
    assert.equal((await readSettings()).account, undefined);
    setScript({ ana: "de volta na principal" });
    await t.neoterm.chat("ana", "e agora?");
    assert.equal(lastCall("ana").configDir, null);
    assert.equal(argOf(lastCall("ana"), "--resume"), session, "a mesma sessão, de volta");
  });

  it("a troca fica na configuração e vale depois de um restart; com o motor desligado, o terminal grava a troca", async () => {
    const offline = await cli(["account", "use", "conta2"], { NEOTERM_PORT: await closedPort() });
    assert.equal(offline.code, 0, offline.out);
    assert.equal((await readSettings()).account, "conta2");
    const restarted = await startNeoterm({ askWaitMs: 2500 });
    try {
      setScript({ ana: "depois do restart" });
      await restarted.neoterm.chat("ana", "e depois do restart?");
      assert.equal(lastCall("ana").configDir, accountDir("conta2"));
    } finally {
      await restarted.close();
    }
    assert.equal((await use("principal")).status, 200);
  });

  it("se a pasta da conta em uso some, os turnos rodam na principal", async () => {
    await writeSettings({ ...(await readSettings()), account: "sumiu" });
    setScript({ ana: "na principal, sem a pasta" });
    await t.neoterm.chat("ana", "e sem a pasta?");
    assert.equal(lastCall("ana").configDir, null);
    assert.equal((await t.neoterm.state()).account.name, "principal");
    assert.equal((await use("principal")).status, 200);
  });
});

describe("o que parou no limite roda de novo na conta nova", () => {
  // A conta2 fica sem login enquanto o limite acontece: sem outra conta com espaço, a troca automática
  // não acontece, o trabalho espera, e o teste é o da troca à mão (test/auto-switch.test.ts testa a automática).
  const loginFile = () => join(accountDir("conta2"), "logged-in");

  it("a retomada do turno, a consulta adiada e a revisão pausada rodam logo depois da troca, na conta nova", async () => {
    assert.equal((await use("principal")).status, 200);
    rmSync(loginFile());
    // Na principal, as três param no limite do plano.
    const project = projectRepo("projeto-limite-contas");
    setScript({ caio: call("register_expectation", { title: "revisão no limite", folder: project.folder, text: EXPECTATION }) });
    const expectation = Number(/Expectativa (\d+) registrada/.exec((await t.neoterm.chat("caio", "registra")).text)![1]);
    const commit = project.commit("muda");
    setScript({
      ana: [`!erro ${LIMIT}`, "ana continuou na conta2"],
      beto: [`!erro ${LIMIT}`, "beto respondeu na conta2"],
      caio: [
        `!mcp ask_agent ${JSON.stringify({ agent: "beto", question: "e o limite?" })}`,
        call("request_review", { expectation, commit, base: project.base, request: "x", tested: "y" }),
        "caio leu",
        "caio leu",
      ],
      revisor: [`!erro ${LIMIT}`, answer(verdict(commit, 1))],
    });
    await t.neoterm.chat("ana", "trabalha");
    await t.neoterm.chat("caio", "pergunta ao beto");
    await t.neoterm.chat("caio", "pede a revisão");
    const review = (await t.db.select().from(reviews).where(eq(reviews.expectationNumber, expectation)))[0]!;
    const roundOf = async () => (await t.db.select().from(reviewRounds).where(and(eq(reviewRounds.reviewNumber, review.number), eq(reviewRounds.round, 1))))[0]!;
    const consultOf = async () => (await t.db.select().from(consults).where(eq(consults.question, "e o limite?")))[0]!;
    await waitFor(async () => (await roundOf()).status === "queued" && (await roundOf()).notBefore !== null);
    const [parked] = await t.db.select().from(followups).where(and(eq(followups.kind, "plan_limit"), eq(followups.status, "scheduled")));
    assert.ok(parked && parked.dueAt.getTime() > Date.now() + 30 * 60_000, "a retomada esperava a renovação");
    const deferred = await consultOf();
    assert.ok(deferred.notBefore && deferred.notBefore.getTime() > Date.now() + 30 * 60_000, "a consulta esperava a renovação");
    assert.ok((await roundOf()).notBefore!.getTime() > Date.now() + 30 * 60_000, "a revisão esperava a renovação");

    // A troca: as três rodam já, na conta2.
    writeFileSync(loginFile(), "1");
    assert.equal((await use("conta2")).status, 200);
    await waitFor(async () => (await messagesOf("ana")).some((message) => message.text.includes("ana continuou na conta2")), 20_000);
    await waitFor(async () => (await consultOf()).status === "answered" && (await consultOf()).delivery === "done", 20_000);
    await waitFor(async () => (await roundOf()).status === "done" && (await roundOf()).delivery === "done", 20_000);
    assert.equal(lastCall("ana").configDir, accountDir("conta2"));
    assert.equal(lastCall("beto").configDir, accountDir("conta2"));
    assert.equal(fakeCalls().filter((entry) => entry.agent === "revisor").at(-1)?.configDir, accountDir("conta2"));
    assert.equal((await t.db.select().from(followups).where(eq(followups.id, parked!.id)))[0]?.status, "done");
    await idle();
    assert.equal((await use("principal")).status, 200);
  });

  it("trocar para a mesma conta não solta o que espera a renovação dela", async () => {
    assert.equal((await use("principal")).status, 200);
    rmSync(loginFile());
    setScript({ ana: [`!erro ${LIMIT}`, "não devia rodar"] });
    await t.neoterm.chat("ana", "trabalha de novo");
    const [parked] = await t.db.select().from(followups).where(and(eq(followups.kind, "plan_limit"), eq(followups.status, "scheduled")));
    assert.ok(parked);
    assert.equal((await use("principal")).status, 200);
    await new Promise((resolve) => setTimeout(resolve, 500));
    const [still] = await t.db.select().from(followups).where(eq(followups.id, parked.id));
    assert.deepEqual([still?.status, still?.dueAt.getTime()], ["scheduled", parked.dueAt.getTime()]);
    await t.db.update(followups).set({ status: "cancelled" }).where(eq(followups.id, parked.id));
    writeFileSync(loginFile(), "1");
  });
});

describe("o que bate no limite na conta antiga depois da troca roda já na conta em uso", () => {
  const reviewerCalls = () => fakeCalls().filter((entry) => entry.agent === "revisor");
  /** Espera o Claude falso registrar uma chamada nova de um agente (o processo dele começou). */
  const started = async (agent: string, before: number) => waitFor(() => fakeCalls().filter((entry) => entry.agent === agent).length > before);
  const count = (agent: string) => fakeCalls().filter((entry) => entry.agent === agent).length;

  it("o turno do agente: a retomada é para já, roda na conta2 na mesma sessão, e o aviso diz por quê", async () => {
    assert.equal((await use("principal")).status, 200);
    setScript({ ana: [`!dormir 1500\n!erro ${LIMIT}`, "ana retomou na conta2"] });
    const before = count("ana");
    const turn = t.neoterm.chat("ana", "trabalha devagar");
    await started("ana", before);
    const first = lastCall("ana");
    assert.equal(first.configDir, null, "começou na principal");
    const session = argOf(first, "--resume") ?? argOf(first, "--session-id");
    // A troca enquanto o turno roda; ele bate no limite depois dela.
    assert.equal((await use("conta2")).status, 200);
    await turn;
    const [parked] = await t.db.select().from(followups).where(and(eq(followups.kind, "plan_limit"), eq(followups.status, "scheduled")));
    assert.ok(parked, "a retomada ficou agendada");
    assert.ok(parked.dueAt.getTime() <= Date.now(), `a retomada é para já, e não para a renovação da principal (${parked.dueAt.toISOString()})`);
    const notice = "O plano da conta principal chegou ao limite. A conta em uso agora é a conta2: o neoterm retoma esta conversa nela em seguida.";
    assert.ok((await messagesOf("ana")).some((message) => message.text === notice), "o aviso na conversa");
    // A varredura seguinte do agendador a roda.
    await t.neoterm.scheduler.tick();
    await waitFor(async () => (await messagesOf("ana")).some((message) => message.text === "ana retomou na conta2"), 15_000);
    const resumed = lastCall("ana");
    assert.equal(resumed.configDir, accountDir("conta2"));
    assert.equal(argOf(resumed, "--resume"), session, "a mesma sessão");
    assert.match(resumed.prompt, /^\[Pode continuar\]\nO seu último turno nesta conversa parou no limite do plano do Claude/);
    await idle();
    assert.equal((await use("principal")).status, 200);
  });

  it("a consulta: roda de novo já, na conta2, e a resposta chega a quem perguntou, sem dizer que ele foi pausado", async () => {
    assert.equal((await use("principal")).status, 200);
    setScript({
      beto: [`!dormir 1500\n!erro ${LIMIT}`, "beto respondeu depois da troca"],
      caio: [`!mcp ask_agent ${JSON.stringify({ agent: "beto", question: "trocou no meio?" })}`, "caio leu a resposta"],
    });
    const before = count("beto");
    const asking = t.neoterm.chat("caio", "pergunta ao beto");
    await started("beto", before);
    assert.equal(lastCall("beto").configDir, null, "começou na principal");
    assert.equal((await use("conta2")).status, 200);
    const reply = (await asking).text;
    const consult = async () => (await t.db.select().from(consults).where(eq(consults.question, "trocou no meio?")))[0]!;
    await waitFor(async () => (await consult()).status === "answered", 15_000);
    assert.equal(count("beto") - before, 2, "rodou duas vezes: a do limite e a de novo");
    assert.equal(lastCall("beto").configDir, accountDir("conta2"));
    assert.doesNotMatch(reply, /pausado|não pôde responder agora/);
    // A resposta chega uma vez só: na própria chamada, ou depois, numa entrega na conversa de quem
    // perguntou (se a espera da chamada acabou antes).
    const inReply = reply.includes("beto respondeu depois da troca");
    const delivered = async () => (await messagesOf("caio")).filter((message) => message.author === "system" && message.text.includes("beto respondeu depois da troca")).length;
    if (inReply) {
      await idle();
      // Respondida na chamada: a entrega já está feita (done), sem nota na conversa.
      assert.equal(await delivered(), 0, "respondida na chamada, sem entrega repetida");
      assert.equal((await consult()).delivery, "done");
    } else {
      await waitFor(async () => (await delivered()) === 1, 15_000);
    }
    await idle();
    assert.equal((await use("principal")).status, 200);
  });

  it("a revisão: continua já, na conta2, na mesma sessão do revisor, e as revisões não ficam pausadas", async () => {
    assert.equal((await use("principal")).status, 200);
    const project = projectRepo("projeto-a1-revisao");
    setScript({ caio: call("register_expectation", { title: "revisão que troca de conta", folder: project.folder, text: EXPECTATION }) });
    const expectation = Number(/Expectativa (\d+) registrada/.exec((await t.neoterm.chat("caio", "registra")).text)![1]);
    const commit = project.commit("muda");
    setScript({
      caio: [call("request_review", { expectation, commit, base: project.base, request: "x", tested: "y" }), "caio leu o veredito"],
      revisor: [`!dormir 1500\n!erro ${LIMIT}`, answer(verdict(commit, 1))],
    });
    const before = reviewerCalls().length;
    await t.neoterm.chat("caio", "pede a revisão");
    await waitFor(() => reviewerCalls().length > before);
    const first = reviewerCalls().at(-1)!;
    assert.equal(first.configDir, null, "começou na principal");
    const session = argOf(first, "--session-id");
    assert.equal((await use("conta2")).status, 200);
    const review = (await t.db.select().from(reviews).where(eq(reviews.expectationNumber, expectation)))[0]!;
    const round = async () => (await t.db.select().from(reviewRounds).where(and(eq(reviewRounds.reviewNumber, review.number), eq(reviewRounds.round, 1))))[0]!;
    // Se as revisões ficassem pausadas até a renovação da principal, a rodada não voltaria a rodar.
    await waitFor(async () => (await round()).status === "done" && (await round()).delivery === "done", 20_000);
    const calls = reviewerCalls().slice(before);
    assert.equal(calls.length, 2);
    assert.equal(calls[1]!.configDir, accountDir("conta2"));
    assert.equal(argOf(calls[1]!, "--resume"), session, "a mesma sessão do revisor");
    assert.match(calls[1]!.prompt, /^A rodada 1 desta revisão foi interrompida/);
    assert.equal((await round()).attempts, 1, "o limite não contou como tentativa");
    await idle();
    assert.equal((await use("principal")).status, 200);
  });
});

describe("o uso do plano é por conta", () => {
  it("cada turno conta para a conta em que rodou; o rodapé mostra a conta em uso e o uso dela", async () => {
    assert.equal((await use("principal")).status, 200);
    setScript({ ana: "!plano 0.9 60\nna principal" });
    await t.neoterm.chat("ana", "gasta na principal");
    assert.equal((await use("conta2")).status, 200);
    setScript({ ana: "!plano 0.2 60\nna conta2" });
    await t.neoterm.chat("ana", "gasta na conta2");
    const state = await t.neoterm.state();
    assert.deepEqual(state.account, { name: "conta2", count: 3 });
    assert.equal(state.planUsage?.fiveHour?.utilization, 0.2, "o uso da conta2, e não o da principal");
    const byAccount = Object.fromEntries((await accounts()).map((account) => [account.name, account.usage?.fiveHour?.utilization ?? null]));
    assert.deepEqual(byAccount, { principal: 0.9, conta2: 0.2, conta3: null });
    // De volta à principal: o uso dela, e não o do último turno (que foi na conta2).
    assert.equal((await use("principal")).status, 200);
    assert.equal((await t.neoterm.state()).planUsage?.fiveHour?.utilization, 0.9);
    assert.equal((await use("conta2")).status, 200);
    // O account list mostra o uso de cada conta (o Claude falso informa a semana em 20%).
    const listed = await cli(["account", "list"]);
    assert.equal(listed.code, 0, listed.out);
    assert.match(listed.out, /○ principal\s+plano pro · 5 h 90% · semana 20%\n/);
    assert.match(listed.out, /● conta2\s+plano pro · 5 h 20% · semana 20% · em uso\n/);
    assert.match(listed.out, /○ conta3\s+sem login\n/);

    const ui = render(h(App, { api: httpApi(t.base), cwd: CLAUDE_HOME, readClipboardImage: async () => null }));
    const frame = () => ui.lastFrame() ?? "";
    try {
      await waitFor(() => frame().includes("● motor · conta conta2 · plano 20%")).catch(() => assert.fail(`o rodapé:\n${frame()}`));
    } finally {
      ui.unmount();
    }
  });

  it("na tela de config, ←→ na linha da conta troca a conta", async () => {
    const ui = render(h(App, { api: httpApi(t.base), cwd: CLAUDE_HOME, readClipboardImage: async () => null }));
    const frame = () => ui.lastFrame() ?? "";
    const press = async (key: string) => {
      ui.stdin.write(key);
      await new Promise((resolve) => setTimeout(resolve, 40));
    };
    const seen = (text: string) => waitFor(() => frame().includes(text)).catch(() => assert.fail(`não apareceu: ${text}\n---\n${frame()}`));
    try {
      await seen("AGENTES");
      await press("\x1b");
      await press("c");
      await seen("COR DE DESTAQUE");
      // Numa janela baixa, a seção da conta fica abaixo da dobra: descendo até ela, a tela rola.
      for (let step = 0; step < 20; step++) await press("\x1b[B");
      await seen("CONTA DO CLAUDE");
      await waitFor(() => /▌ +principal +conta2 +conta3 +←→ troca/.test(frame())).catch(() => assert.fail(`a linha da conta:\n${frame()}`));
      await press("\x1b[D");
      await seen("conta do Claude: principal");
      assert.equal((await readSettings()).account, undefined);
    } finally {
      ui.unmount();
    }
  });
});

describe("remover uma conta", () => {
  it("sai do login, apaga a pasta e deixa as sessões compartilhadas; não remove a principal nem a em uso", async () => {
    // Uma sessão de verdade na pasta compartilhada: tem de ficar.
    const kept = join(sharedSessions(), "-projeto", "sessao.jsonl");
    mkdirSync(join(sharedSessions(), "-projeto"), { recursive: true });
    writeFileSync(kept, '{"type":"user"}\n');
    assert.equal((await use("conta2")).status, 200);

    assert.match((await cli(["account", "remove", "principal"])).out, /a conta principal não sai pelo neoterm/);
    const active = await cli(["account", "remove", "conta2"]);
    assert.equal(active.code, 1);
    assert.match(active.out, /conta2 está em uso: troque antes com neoterm account use <outra>/);
    assert.ok(existsSync(accountDir("conta2")));

    assert.equal((await use("principal")).status, 200);
    const removed = await cli(["account", "remove", "conta2"]);
    assert.equal(removed.code, 0, removed.out);
    assert.match(removed.out, /✓ conta2 removida/);
    assert.ok(!existsSync(accountDir("conta2")), "a pasta saiu");
    const logouts = readFileSync(join(FAKE_STATE, "auth.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { command: string; configDir: string | null })
      .filter((entry) => entry.command === "logout");
    assert.deepEqual(logouts, [{ command: "logout", configDir: accountDir("conta2") }], "saiu do login dela, e só dela");
    assert.equal(readFileSync(kept, "utf8"), '{"type":"user"}\n', "as sessões ficaram");
    assert.deepEqual((await accounts()).map((account) => account.name), ["principal", "conta3"]);
    await assert.rejects(removeAccount("nao-existe", "principal"), /não existe a conta nao-existe/);
  });
});
