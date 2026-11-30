import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it, mock } from "node:test";
import { argOf, fakeCalls, makeAgent, setScript, startNeoterm, type TestNeoterm, waitFor } from "./harness.ts";
import { answer, call, EXPECTATION, projectRepo, skillsRepo, verdict } from "./review-helpers.ts";

const { readSettings, writeSettings } = await import("../src/config.ts");
const { accountDir, prepareAccount } = await import("../src/accounts.ts");
const { consults, followups, reviewRounds, reviews } = await import("../src/db/schema.ts");
const { ensureAgentRow } = await import("../src/store/conversations.ts");
const { and, eq } = await import("drizzle-orm");

/*
 * A troca automática de conta do Claude: a conta em uso chega ao limite, e o neoterm passa para a
 * próxima com login e espaço. As contas são preparadas direto, sem o login do CLI: o Claude falso tem o
 * login de uma conta quando há o arquivo logged-in na pasta dela. Os limites conhecidos ficam na
 * memória do motor: cada teste começa com um motor novo, na conta principal.
 */

const HOUR = 3_600_000;
let t: TestNeoterm;
let offsetMs = 0;

/** O aviso de limite do Claude Code, renovando daqui a `minutes`. */
function limitIn(minutes: number): string {
  const reset = new Date(Math.floor((Date.now() + minutes * 60_000) / 60_000) * 60_000);
  const clock = new Intl.DateTimeFormat("en-US", { timeZone: "America/Sao_Paulo", hour: "numeric", minute: "2-digit", hour12: true })
    .format(reset)
    .replace(/[\s ]?([AP]M)/i, (_, half: string) => half.toLowerCase());
  return `You've hit your 5-hour limit · resets ${clock} (America/Sao_Paulo)`;
}
const LIMIT = limitIn(60);
const LIMIT_LATE = limitIn(180);

before(async () => {
  await writeSettings({ ...(await readSettings()), skills: skillsRepo() });
  for (const slug of ["ana", "beto", "caio"]) await makeAgent(slug, {});
  // Na ordem da lista: principal, conta2 (com login), conta3 (sem login), conta4 (com login).
  for (const name of ["conta2", "conta3", "conta4"]) await prepareAccount(name);
  for (const name of ["conta2", "conta4"]) writeFileSync(join(accountDir(name), "logged-in"), "1");
  t = await startNeoterm({ askWaitMs: 5000, now: () => new Date(Date.now() + offsetMs) });
});
after(() => t.close());

/**
 * Um motor novo, sem limites conhecidos, na conta principal. As retomadas que um teste deixou
 * agendadas saem: a primeira varredura do teste seguinte as rodaria no meio dele.
 */
async function fresh(): Promise<void> {
  await t.close();
  offsetMs = 0;
  const { account: _active, ...settings } = await readSettings();
  await writeSettings(settings);
  t = await startNeoterm({ askWaitMs: 5000, now: () => new Date(Date.now() + offsetMs) });
  await t.db.update(followups).set({ status: "cancelled" }).where(eq(followups.status, "scheduled"));
}

const calls = (agent: string) => fakeCalls().filter((entry) => entry.agent === agent);
const active = async () => (await readSettings()).account ?? "principal";
const idle = () => waitFor(() => t.neoterm.core.engine.running.length === 0, 20_000);
const use = (name: string) => t.api("/accounts/use", { body: { name } });

describe("a troca automática de conta", () => {
  it("a conta em uso no limite troca para a próxima com login e espaço, pulando a sem login; o que parou roda nela; uma linha no log", async () => {
    await fresh();
    const logged = mock.method(console, "log", () => {});
    try {
      const before = calls("ana").length;
      setScript({ ana: [`!erro ${LIMIT}`, `!erro ${LIMIT}`, "ana terminou na conta4"] });
      await t.neoterm.chat("ana", "trabalha");
      // Na principal: a próxima é a conta2, com login.
      assert.equal(await active(), "conta2");
      // Sem varredura do agendador no meio (o motor de teste não tem o relógio de 30 s): a retomada
      // roda logo depois da troca, pela passada que o próprio neoterm pede.
      await waitFor(() => calls("ana").length - before >= 2, 10_000);
      // Na conta2: a conta3 não tem login; vai para a conta4.
      await waitFor(async () => (await active()) === "conta4", 10_000);
      await waitFor(() => calls("ana").length - before >= 3, 10_000);
      await idle();
      const turns = calls("ana").slice(before);
      assert.deepEqual(turns.map((turn) => turn.configDir), [null, accountDir("conta2"), accountDir("conta4")]);
      const session = argOf(turns[0]!, "--resume") ?? argOf(turns[0]!, "--session-id");
      assert.deepEqual([argOf(turns[1]!, "--resume"), argOf(turns[2]!, "--resume")], [session, session], "a mesma sessão");
      const lines = logged.mock.calls.map((entry) => String(entry.arguments[0])).filter((line) => line.startsWith("conta do Claude:"));
      assert.equal(lines.length, 2, lines.join("\n"));
      assert.match(lines[0]!, /^conta do Claude: principal chegou ao limite \(renova .+\); os próximos turnos rodam na conta2$/);
      assert.match(lines[1]!, /^conta do Claude: conta2 chegou ao limite \(renova .+\); os próximos turnos rodam na conta4$/);
      // Fica na conta4 enquanto ela tem espaço, mesmo depois de a principal e a conta2 renovarem.
      offsetMs = 2 * HOUR;
      try {
        await t.neoterm.scheduler.tick();
      } finally {
        offsetMs = 0;
      }
      assert.equal(await active(), "conta4");
    } finally {
      logged.mock.restore();
    }
  });

  it("a consulta que bate no limite troca a conta e roda de novo na nova", async () => {
    await fresh();
    const before = calls("beto").length;
    setScript({ beto: [`!erro ${LIMIT}`, "beto respondeu na conta2"], caio: `!mcp ask_agent ${JSON.stringify({ agent: "beto", question: "e a conta?" })}` });
    const reply = (await t.neoterm.chat("caio", "pergunta ao beto")).text;
    assert.equal(await active(), "conta2");
    assert.deepEqual(calls("beto").slice(before).map((turn) => turn.configDir), [null, accountDir("conta2")]);
    assert.equal((await t.db.select().from(consults).where(eq(consults.question, "e a conta?")))[0]?.status, "answered");
    assert.match(reply, /beto respondeu na conta2/);
    await idle();
  });

  it("a revisão que bate no limite troca a conta e continua na nova, na mesma sessão do revisor", async () => {
    await fresh();
    const project = projectRepo("projeto-troca-automatica");
    setScript({ caio: call("register_expectation", { title: "troca na revisão", folder: project.folder, text: EXPECTATION }) });
    const expectation = Number(/Expectativa (\d+) registrada/.exec((await t.neoterm.chat("caio", "registra")).text)![1]);
    const commit = project.commit("muda");
    const before = calls("revisor").length;
    setScript({
      caio: [call("request_review", { expectation, commit, base: project.base, request: "x", tested: "y" }), "caio leu o veredito"],
      revisor: [`!erro ${LIMIT}`, answer(verdict(commit, 1))],
    });
    await t.neoterm.chat("caio", "pede a revisão");
    const review = (await t.db.select().from(reviews).where(eq(reviews.expectationNumber, expectation)))[0]!;
    const round = async () => (await t.db.select().from(reviewRounds).where(and(eq(reviewRounds.reviewNumber, review.number), eq(reviewRounds.round, 1))))[0]!;
    await waitFor(async () => (await round()).status === "done" && (await round()).delivery === "done", 20_000);
    assert.equal(await active(), "conta2");
    const reviewer = calls("revisor").slice(before);
    assert.deepEqual(reviewer.map((turn) => turn.configDir), [null, accountDir("conta2")]);
    assert.equal(argOf(reviewer[1]!, "--resume"), argOf(reviewer[0]!, "--session-id"), "a mesma sessão do revisor");
    await idle();
  });

  it("todas no limite: não troca e o trabalho espera; quando uma renova, a varredura troca para ela e o que esperava roda", async () => {
    await fresh();
    // A conta2 e a conta4 já estão no limite, até daqui a 1 h; a conta3 não tem login.
    await t.neoterm.limitReached("conta2", new Date(Date.now() + HOUR));
    await t.neoterm.limitReached("conta4", new Date(Date.now() + HOUR));
    const beto = await ensureAgentRow(t.db, "beto");
    const before = calls("beto").length;
    setScript({ beto: [`!erro ${LIMIT_LATE}`, "beto continuou na conta2"] });
    await t.neoterm.chat("beto", "trabalha");
    assert.equal(await active(), "principal", "sem outra conta com espaço, não troca");
    const [parked] = await t.db
      .select()
      .from(followups)
      .where(and(eq(followups.agentId, beto.id), eq(followups.kind, "plan_limit"), eq(followups.status, "scheduled")));
    assert.ok(parked && parked.dueAt.getTime() > Date.now() + 2 * HOUR, "espera a renovação da principal, daqui a 3 h");
    // Duas horas depois, a conta2 renovou e a principal não: a varredura troca, e o que esperava roda.
    offsetMs = 2 * HOUR;
    try {
      await t.neoterm.scheduler.tick();
      assert.equal(await active(), "conta2");
      // A varredura que trocou pediu outra, que roda logo que ela termina: a retomada não espera 30 s.
      await waitFor(() => calls("beto").length - before >= 2, 10_000);
      await idle();
    } finally {
      offsetMs = 0;
    }
    assert.equal(calls("beto").slice(before)[1]!.configDir, accountDir("conta2"));
  });

  it("a conta que a pessoa escolhe perde o limite conhecido, e a varredura não a tira de lá", async () => {
    await fresh();
    await t.neoterm.limitReached("conta2", new Date(Date.now() + HOUR));
    assert.equal((await use("conta2")).status, 200);
    // A troca dispara uma varredura em segundo plano, e enquanto ela roda um tick não faz nada: algumas
    // varreduras de verdade, com folga entre elas, antes de conferir.
    for (let sweep = 0; sweep < 3; sweep++) {
      await new Promise((resolve) => setTimeout(resolve, 150));
      await t.neoterm.scheduler.tick();
    }
    assert.equal(await active(), "conta2", "a escolha da pessoa vale");
  });

  it("a escolha segue a lista a partir da conta em uso, dando a volta", async () => {
    await fresh();
    assert.equal((await use("conta2")).status, 200);
    // Da conta2, a próxima com login e espaço é a conta4 (a conta3 não tem login), e não a principal,
    // que vem antes na lista.
    setScript({ caio: `!erro ${LIMIT}` });
    await t.neoterm.chat("caio", "trabalha na conta2");
    assert.equal(await active(), "conta4");
    await idle();
  });

  it("a conta com uma janela do plano a 100% não é escolhida", async () => {
    await fresh();
    // A conta4 gastou a janela de 5 horas inteira (um turno nela informou 100%, renovando em 2 h).
    assert.equal((await use("conta4")).status, 200);
    setScript({ ana: "!plano 1 120\nna conta4" });
    await t.neoterm.chat("ana", "gasta");
    assert.equal((await use("conta2")).status, 200);
    // Na conta2, o limite: a conta3 não tem login e a conta4 está a 100%; vai para a principal.
    setScript({ caio: `!erro ${LIMIT}` });
    await t.neoterm.chat("caio", "trabalha");
    assert.equal(await active(), "principal");
    await idle();
  });
});
