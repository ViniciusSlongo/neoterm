import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it, mock } from "node:test";
import { Box } from "ink";
import { render } from "ink-testing-library";
import { createElement as h } from "react";
import { fakeCalls, makeAgent, makeFolder, setScript, startNeoterm, type TestNeoterm, waitFor } from "./harness.ts";
import { answer, call, EXPECTATION, projectRepo, skillsRepo, verdict } from "./review-helpers.ts";

const { readSettings, writeSettings } = await import("../src/config.ts");
const { attention, expectations, expectationVersions, reviewChecks, reviewFindings, reviewRounds, reviews } = await import("../src/db/schema.ts");
const { ensureAgentRow, mainConversation } = await import("../src/store/conversations.ts");
const { getGroup } = await import("../src/groups/store.ts");
const { readVerdict } = await import("../src/review/verdict.ts");
const { App } = await import("../src/tui/app.ts");
const { renderReviewDetail } = await import("../src/tui/reviews.ts");
const { checkLog } = await import("../src/review/checks.ts");
const { httpApi } = await import("../src/tui/api.ts");
const { and, asc, eq, isNull } = await import("drizzle-orm");

/*
 * Parte 4 da ferramenta de revisão: o registro dos achados, a ferramenta list_findings, o log das
 * revisões (HTTP e a tela da TUI) e as duas correções da revisão da Parte 3 (o aviso que aponta
 * para o grupo; o veredito mais recente do commit fica em test/push-gate.test.ts).
 */

let t: TestNeoterm;
let settings: Awaited<ReturnType<typeof readSettings>>;
before(async () => {
  t = await startNeoterm();
  settings = await readSettings();
  await writeSettings({ ...settings, skills: skillsRepo() });
  for (const slug of ["lia", "teo"]) await makeAgent(slug, {});
});
after(async () => {
  await writeSettings(settings);
  await t.close();
});

type Message = { author: string; text: string };
const messagesOf = async (slug: string) => (await t.api<{ messages: Message[] }>(`/agents/${slug}/messages?limit=200`)).body.messages;
const roundOf = async (review: number, round: number) =>
  (await t.db.select().from(reviewRounds).where(and(eq(reviewRounds.reviewNumber, review), eq(reviewRounds.round, round))))[0]!;
const findingsOf = (review: number) => t.db.select().from(reviewFindings).where(eq(reviewFindings.reviewNumber, review)).orderBy(asc(reviewFindings.findingId));
const reviewOf = async (expectation: number) => (await t.db.select().from(reviews).where(eq(reviews.expectationNumber, expectation)))[0]!;

/** O agente registra a expectativa e devolve o número. */
async function register(agent: string, folder: string, title: string): Promise<number> {
  setScript({ [agent]: call("register_expectation", { title, folder, text: EXPECTATION }) });
  const outcome = await t.neoterm.chat(agent, "registra");
  return Number(/Expectativa (\d+) registrada/.exec(outcome.text)![1]);
}

/** Uma rodada inteira: o agente pede, o revisor responde pelo roteiro, e o agente lê o veredito. */
async function round(agent: string, args: Record<string, unknown>, reviewer: string | string[], read: string): Promise<string> {
  setScript({ [agent]: [call("request_review", args), read], revisor: reviewer });
  const outcome = await t.neoterm.chat(agent, "pede a revisão");
  await waitFor(async () => (await messagesOf(agent)).at(-1)?.text === read, 15_000);
  return outcome.text;
}

/** Os campos de um registro que o teste confere. */
const fields = (finding: typeof reviewFindings.$inferSelect) => {
  const { reviewNumber: _, foundAt: __, closedAt: ___, ...rest } = finding;
  return rest;
};

describe("o registro dos achados", () => {
  let project: ReturnType<typeof projectRepo>;
  let expectation: number;
  let review: number;
  const args = (commit: string) => ({ expectation, commit, base: project.base, request: "a pessoa pediu x = 2", tested: "rodei" });

  before(async () => {
    project = projectRepo("projeto-achados");
    expectation = await register("lia", project.folder, "achados de várias rodadas");
  });

  it("rodada 1: cada achado vira um registro aberto, com os campos do veredito", async () => {
    const commit = project.commit("rodada 1");
    const first = verdict(commit, 1, {
      achados: [
        { id: "A1", nivel: "bloqueia", angulo: "bugs", regra: "hw.testes.x", local: "app.ts:1", achado: "o x continua 1", evidencia: "cat app.ts", sugestao: "troque para 2" },
        { id: "A2", nivel: "sugestao", angulo: "testes", local: "app.test.ts", achado: "falta o teste do x" },
      ],
    });
    await round("lia", args(commit), answer(first), "lia leu a 1");
    review = (await reviewOf(expectation)).number;
    const rows = await findingsOf(review);
    assert.deepEqual(rows.map(fields), [
      { findingId: "A1", level: "bloqueia", angle: "bugs", rule: "hw.testes.x", location: "app.ts:1", text: "o x continua 1", evidence: "cat app.ts", suggestion: "troque para 2", status: "open", firstRound: 1, lastRound: 1, closedRound: null, checkId: null },
      { findingId: "A2", level: "sugestao", angle: "testes", rule: null, location: "app.test.ts", text: "falta o teste do x", evidence: null, suggestion: null, status: "open", firstRound: 1, lastRound: 1, closedRound: null, checkId: null },
    ]);
    const finished = (await roundOf(review, 1)).finishedAt!;
    assert.deepEqual(rows.map((row) => row.foundAt.getTime()), [finished.getTime(), finished.getTime()], "apareceu quando a rodada terminou");
    assert.equal((await roundOf(review, 1)).findingsRecorded, true);
  });

  it("rodada 2: o resolvido fecha, o que continua é o mesmo registro com os campos novos, e o novo abre", async () => {
    const commit = project.commit("rodada 2");
    const second = verdict(commit, 2, {
      achados: [
        { id: "A2", nivel: "bloqueia", angulo: "testes", local: "app.test.ts:3", achado: "falta o teste do x, e agora bloqueia" },
        { id: "A3", nivel: "sugestao", angulo: "simplicidade", local: "app.ts:2", achado: "nome confuso" },
      ],
      anteriores: [{ id: "A1", local: "app.ts:1", achado: "o x continua 1", resolvido: true }],
    });
    await round("lia", args(commit), answer(second), "lia leu a 2");
    const rows = await findingsOf(review);
    assert.deepEqual(
      rows.map((row) => [row.findingId, row.status, row.level, row.text, row.firstRound, row.lastRound, row.closedRound]),
      [
        ["A1", "resolved", "bloqueia", "o x continua 1", 1, 1, 2],
        ["A2", "open", "bloqueia", "falta o teste do x, e agora bloqueia", 1, 2, null],
        ["A3", "open", "sugestao", "nome confuso", 2, 2, null],
      ],
    );
    assert.equal(rows[0]!.closedAt?.getTime(), (await roundOf(review, 2)).finishedAt!.getTime());
  });

  it("rodada 3 aprovada: o dado como resolvido fecha resolvido; o que sumiu, não repetido", async () => {
    const commit = project.commit("rodada 3");
    const third = verdict(commit, 3, {
      status: "aprovado",
      expectativa: [
        { id: "E1", resultado: "atendido", evidencia: "x = 2 no app.ts" },
        { id: "E2", resultado: "pendente" },
      ],
      achados: [],
      anteriores: [{ id: "A3", local: "app.ts:2", achado: "nome confuso", resolvido: true }],
    });
    await round("lia", args(commit), answer(third), "lia leu a 3");
    assert.deepEqual(
      (await findingsOf(review)).map((row) => [row.findingId, row.status, row.closedRound]),
      [
        ["A1", "resolved", 2],
        ["A2", "dropped", 3],
        ["A3", "resolved", 3],
      ],
    );
  });

  it("o detalhe mostra a expectativa pelo último veredito, mesmo com uma rodada depois que falhou", async () => {
    const commit = project.commit("rodada 4");
    const incoherent = answer(verdict(commit, 4, { status: "aprovado" }));
    await round("lia", args(commit), [incoherent, incoherent], "lia leu a 4");
    const detail = await t.api<Record<string, unknown>>(`/reviews/${review}`);
    assert.deepEqual([detail.body.round, detail.body.state, detail.body.verdictRound], [4, "failed", 3]);
    assert.deepEqual((detail.body.items as Record<string, unknown>[])[0], { id: "E1", expected: "app.ts exporta x = 2.", pending: false, result: "atendido", evidence: "x = 2 no app.ts" });
    assert.deepEqual((detail.body.rounds as Record<string, unknown>[]).map((entry) => entry.state), ["changes", "changes", "approved", "failed"]);
    assert.deepEqual(
      (detail.body.findings as Record<string, unknown>[]).map((entry) => [entry.id, entry.status]),
      [
        ["A1", "resolved"],
        ["A2", "dropped"],
        ["A3", "resolved"],
      ],
    );
  });

  it("uma rodada que termina sem veredito não muda nenhum registro", async () => {
    const before = await findingsOf(review);
    const commit = project.commit("rodada 5");
    const incoherent = answer(verdict(commit, 5, { status: "aprovado" }));
    await round("lia", args(commit), [incoherent, incoherent], "lia leu a 5");
    assert.equal((await roundOf(review, 5)).status, "failed");
    assert.deepEqual(await findingsOf(review), before);
  });
});

describe("o veredito sem id nos achados", () => {
  const items = [{ id: "E1", expected: "x = 2", verify: "ler", pending: false }];
  const base = { status: "mudancas", commit: "abc1234", rodada: 2, expectativa: [{ id: "E1", resultado: "nao_atendido" }] };

  it("achado sem id, id repetido e entrada de anteriores sem id são problemas", () => {
    const read = readVerdict(
      answer({
        ...base,
        achados: [
          { nivel: "sugestao", achado: "um achado sem id nenhum" },
          { id: "A2", nivel: "bloqueia", achado: "um" },
          { id: " a2", nivel: "sugestao", achado: "dois" },
        ],
        anteriores: [{ local: "app.ts:1", achado: "o de antes", resolvido: true }],
      }),
      { round: 2, commit: "abc1234", items },
    );
    assert.deepEqual(read.ok ? [] : read.problems, [
      'o achado 1 ("um achado sem id nenhum") não tem "id"',
      'o id A2 se repete em "achados"',
      'a entrada 1 de "anteriores" não tem "id" (use o id do achado da rodada passada)',
    ]);
    assert.equal(readVerdict(answer({ ...base, achados: [{ id: "A1", nivel: "bloqueia", achado: "um" }], anteriores: [] }), { round: 2, commit: "abc1234", items }).ok, true);
  });

  it("o neoterm pede a correção dizendo o problema, e o veredito corrigido entra no registro", async () => {
    const project = projectRepo("projeto-sem-id");
    const expectation = await register("teo", project.folder, "achado sem id");
    const commit = project.commit("muda");
    const withoutId = verdict(commit, 1, { achados: [{ nivel: "bloqueia", angulo: "bugs", local: "app.ts:1", achado: "o x continua 1" }] });
    await round("teo", { expectation, commit, base: project.base, request: "x", tested: "y" }, [answer(withoutId), answer(verdict(commit, 1))], "teo leu");
    const correction = fakeCalls().filter((entry) => entry.agent === "revisor").at(-1)!;
    assert.match(correction.prompt, /^O bloco hw-veredito da rodada 1 não está certo:\n- o achado 1 \("o x continua 1"\) não tem "id"/);
    const review = (await reviewOf(expectation)).number;
    assert.deepEqual((await findingsOf(review)).map((row) => [row.findingId, row.status]), [["A1", "open"]]);
  });
});

describe("as rodadas que terminaram antes do registro", () => {
  it("entram quando o motor liga, na ordem das rodadas, uma vez só", async () => {
    const lia = await ensureAgentRow(t.db, "lia");
    const conversation = await mainConversation(t.db, lia.id);
    const [expectation] = await t.db.insert(expectations).values({ title: "de antes", folder: makeFolder("projeto-antes"), agentId: lia.id, agentSlug: "lia" }).returning();
    const [review] = await t.db
      .insert(reviews)
      .values({ expectationNumber: expectation!.number, agentId: lia.id, agentSlug: "lia", folder: expectation!.folder, sessionId: crypto.randomUUID() })
      .returning();
    const commit = "a".repeat(40);
    const done = (n: number, value: Record<string, unknown>) => ({
      reviewNumber: review!.number,
      round: n,
      expectationVersion: 1,
      commit,
      base: commit,
      request: "x",
      tested: "y",
      conversationId: conversation.id,
      status: "done" as const,
      verdict: value as never,
      verdictStatus: "mudancas" as const,
      blockers: 1,
      delivery: "done" as const,
      findingsRecorded: false,
      finishedAt: new Date(Date.now() - (3 - n) * 60_000),
    });
    // Gravadas na ordem inversa: quem registra segue a ordem das rodadas, não a das linhas.
    await t.db.insert(reviewRounds).values(
      done(2, verdict(commit, 2, { achados: [{ id: "A2", nivel: "bloqueia", achado: "o segundo" }], anteriores: [{ id: "A1", resolvido: true }, { id: "A3", resolvido: false }] })),
    );
    await t.db.insert(reviewRounds).values(
      done(1, verdict(commit, 1, { achados: [{ id: "A1", nivel: "bloqueia", achado: "o primeiro" }, { id: "A3", nivel: "sugestao", achado: "o terceiro" }] })),
    );

    const restarted = await startNeoterm();
    try {
      await restarted.neoterm.reviews.recover();
      const first = await findingsOf(review!.number);
      assert.deepEqual(
        first.map((row) => [row.findingId, row.status, row.firstRound, row.closedRound]),
        [
          ["A1", "resolved", 1, 2],
          ["A2", "open", 2, null],
          // Em "anteriores" sem estar resolvido: continua aberto.
          ["A3", "open", 1, null],
        ],
      );
      assert.deepEqual([(await roundOf(review!.number, 1)).findingsRecorded, (await roundOf(review!.number, 2)).findingsRecorded], [true, true]);
      await restarted.neoterm.reviews.recover();
      assert.deepEqual(await findingsOf(review!.number), first, "ligar de novo não muda nada");
    } finally {
      await restarted.close();
    }
  });

  it("os achados e as entradas de anteriores sem id ficam de fora, e cada rodada assim deixa uma linha no log do motor", async () => {
    const lia = await ensureAgentRow(t.db, "lia");
    const conversation = await mainConversation(t.db, lia.id);
    const review = async (title: string) => {
      const [expectation] = await t.db.insert(expectations).values({ title, folder: makeFolder(`projeto-${title}`), agentId: lia.id, agentSlug: "lia" }).returning();
      const [row] = await t.db
        .insert(reviews)
        .values({ expectationNumber: expectation!.number, agentId: lia.id, agentSlug: "lia", folder: expectation!.folder, sessionId: crypto.randomUUID() })
        .returning();
      return row!.number;
    };
    const commit = "b".repeat(40);
    const done = (reviewNumber: number, n: number, value: Record<string, unknown>) => ({
      reviewNumber,
      round: n,
      expectationVersion: 1,
      commit,
      base: commit,
      request: "x",
      tested: "y",
      conversationId: conversation.id,
      status: "done" as const,
      verdict: value as never,
      verdictStatus: "mudancas" as const,
      blockers: 1,
      delivery: "done" as const,
      findingsRecorded: false,
      finishedAt: new Date(Date.now() - (3 - n) * 60_000),
    });
    const loose = await review("sem-id");
    const keyed = await review("com-id");
    await t.db.insert(reviewRounds).values([
      done(loose, 1, verdict(commit, 1, { achados: [{ id: "A1", nivel: "bloqueia", achado: "com id" }, { nivel: "bloqueia", achado: "sem id" }, { nivel: "sugestao", achado: "outro sem id" }] })),
      done(loose, 2, verdict(commit, 2, { achados: [{ nivel: "sugestao", achado: "ainda sem id" }], anteriores: [{ achado: "com id", resolvido: true }, { achado: "sem id", resolvido: false }] })),
      done(keyed, 1, verdict(commit, 1, { achados: [{ id: "A1", nivel: "bloqueia", achado: "tudo com id" }], anteriores: [] })),
    ]);

    const logged = mock.method(console, "error", () => {});
    const restarted = await startNeoterm();
    try {
      await restarted.neoterm.reviews.recover();
    } finally {
      logged.mock.restore();
      await restarted.close();
    }
    const lines = logged.mock.calls.map((entry) => String(entry.arguments[0])).filter((line) => line.startsWith("registro dos achados:"));
    assert.deepEqual(lines, [
      `registro dos achados: revisão ${loose}, rodada 1: 2 achados sem id ficaram fora do registro`,
      `registro dos achados: revisão ${loose}, rodada 2: 1 achado sem id ficou fora do registro; 2 entradas de "anteriores" sem id ficaram de fora`,
    ]);
    // O que tinha id entrou; o "anteriores" sem id não fechou o A1 como resolvido: ele sumiu do veredito, e fecha como não repetido.
    assert.deepEqual((await findingsOf(loose)).map((row) => [row.findingId, row.status, row.closedRound]), [["A1", "dropped", 2]]);
    assert.deepEqual((await findingsOf(keyed)).map((row) => [row.findingId, row.status]), [["A1", "open"]]);
  });
});

describe("list_findings", () => {
  const one = makeFolder("lista-um");
  const two = makeFolder("lista-dois");
  let first: number;
  let second: number;
  let firstExpectation: number;
  const list = async (args: Record<string, unknown>) => {
    setScript({ lia: call("list_findings", args) });
    return (await t.neoterm.chat("lia", "lista os achados")).text.replace(/^\[list_findings\] /, "");
  };

  before(async () => {
    const review = async (folder: string, author: string, title: string) => {
      const [expectation] = await t.db.insert(expectations).values({ title, folder, agentId: `id-${author}`, agentSlug: author }).returning();
      const [row] = await t.db
        .insert(reviews)
        .values({ expectationNumber: expectation!.number, agentId: `id-${author}`, agentSlug: author, folder, sessionId: crypto.randomUUID() })
        .returning();
      return { review: row!.number, expectation: expectation!.number };
    };
    ({ review: first, expectation: firstExpectation } = await review(one, "autor-um", "tarefa um"));
    second = (await review(two, "autor-dois", "tarefa dois")).review;
    const third = (await review(makeFolder("lista-tres"), "autor-tres", "tarefa três")).review;
    const finding = (reviewNumber: number, findingId: string, extra: Partial<typeof reviewFindings.$inferInsert>) =>
      t.db.insert(reviewFindings).values({ reviewNumber, findingId, level: "bloqueia", text: `achado ${findingId}`, firstRound: 1, lastRound: 1, foundAt: new Date(), ...extra });
    // 20/11 12:00 e 22/11 23:30 em São Paulo (23/11 02:30 em UTC); 24/11 10:00.
    await finding(first, "A1", { angle: "bugs", location: "app.ts:1", status: "resolved", closedRound: 2, lastRound: 1, foundAt: new Date("2026-11-20T15:00:00Z") });
    await finding(first, "A2", { level: "sugestao", angle: "testes", foundAt: new Date("2026-11-23T02:30:00Z") });
    await finding(second, "A1", { angle: "seguranca", rule: "hw.seguranca.segredo", location: "env.ts:3", status: "dropped", closedRound: 3, lastRound: 2, foundAt: new Date("2026-11-24T13:00:00Z") });
    // 23/11 01:00 em São Paulo (04:00 em UTC): já é 23/11 nos dois fusos, mas só no da pessoa o dia começou 3 h antes.
    await finding(third, "A1", { angle: "banco", foundAt: new Date("2026-11-23T04:00:00Z") });
  });

  it("por projeto: as contagens e os achados, os mais recentes primeiro", async () => {
    assert.equal(
      await list({ folder: one }),
      [
        "2 achados: 1 bloqueia, 1 sugestão. Por ângulo: bugs 1, testes 1.",
        "",
        `- Revisão ${first}, A2 · sugestao · testes · aberto`,
        `  Expectativa ${firstExpectation}: tarefa um · autor autor-um · projeto ${one} · apareceu dom 22/11 23:30 (rodada 1)`,
        "  Achado: achado A2",
        "",
        `- Revisão ${first}, A1 · bloqueia · bugs · resolvido na rodada 2`,
        `  Expectativa ${firstExpectation}: tarefa um · autor autor-um · projeto ${one} · apareceu sex 20/11 12:00 (rodada 1)`,
        "  Local: app.ts:1",
        "  Achado: achado A1",
      ].join("\n"),
    );
  });

  it("por ângulo, nível e autor; a regra e o não repetido aparecem", async () => {
    const security = await list({ angle: "seguranca" });
    assert.match(security, /^1 achado: 1 bloqueia\. Por ângulo: seguranca 1\.\n/);
    assert.ok(security.includes(`- Revisão ${second}, A1 · bloqueia · seguranca · regra hw.seguranca.segredo · não repetido na rodada 3`), security);
    assert.match(await list({ folder: one, level: "sugestao" }), /^1 achado: 1 sugestão\. Por ângulo: testes 1\./);
    assert.match(await list({ author: "autor-dois" }), new RegExp(`^1 achado: .*\\n\\n- Revisão ${second}, A1 `));
  });

  it("pelo período, no fuso da pessoa, os dois dias inclusive", async () => {
    // 22/11 23:30 em São Paulo é 23/11 em UTC: entra até 22/11 e não desde 23/11. O de 23/11 01:00 entra desde 23/11.
    const until = await list({ until: "2026-11-22" });
    assert.match(until, /^2 achados: /);
    assert.ok(until.includes(`Revisão ${first}, A2`) && until.includes(`Revisão ${first}, A1`));
    const since = await list({ since: "2026-11-23", until: "2026-11-24" });
    assert.match(since, /^2 achados: 2 bloqueiam\. Por ângulo: banco 1, seguranca 1\./);
    assert.ok(since.includes(`Revisão ${second}, A1`) && since.includes("tarefa três"), since);
    assert.match(await list({ since: "2026-11-21", until: "2026-11-21" }), /^Nenhum achado com esses filtros\.$/);
  });

  it("o limite, o filtro sem resultado e a data inválida", async () => {
    const limited = await list({ folder: one, limit: 1 });
    assert.match(limited, /^2 achados: 1 bloqueia, 1 sugestão\. Por ângulo: bugs 1, testes 1\.\nMostrando o mais recente\.\n\n- Revisão \d+, A2 /);
    assert.equal(limited.split("\n- ").length, 2, "um achado só");
    assert.equal(await list({ author: "ninguem" }), "Nenhum achado com esses filtros.");
    assert.equal(await list({ since: "23/11/2026" }), 'Não deu: "since" é uma data AAAA-MM-DD, como 2026-11-23; recebi "23/11/2026".');
    assert.equal(await list({ until: "2026-02-30" }), 'Não deu: "until" é uma data AAAA-MM-DD, como 2026-11-23; recebi "2026-02-30".');
  });

  it("aparece no prompt dos agentes", () => {
    const system = fakeCalls().filter((entry) => entry.agent === "lia").at(-1)!.system;
    assert.match(system, /- list_findings: os achados das revisões de todos os projetos, por projeto, ângulo, nível, autor e período\./);
  });
});

describe("o log das revisões", () => {
  it("GET /reviews: as revisões, da atividade mais recente; GET /reviews/<n>: o detalhe", async () => {
    const project = projectRepo("projeto-log");
    const expectation = await register("teo", project.folder, "log das revisões");
    const commit = project.commit("muda");
    const changes = verdict(commit, 1, { expectativa: [{ id: "E1", resultado: "nao_atendido", evidencia: "o x ainda é 1" }, { id: "E2", resultado: "pendente" }] });
    await round("teo", { expectation, commit, base: project.base, request: "x", tested: "y" }, answer(changes), "teo leu o log");
    const review = (await reviewOf(expectation)).number;

    const { status, body } = await t.api<{ reviews: Record<string, unknown>[] }>("/reviews");
    assert.equal(status, 200);
    assert.deepEqual({ ...body.reviews[0], at: typeof body.reviews[0]?.at }, {
      number: review,
      expectation,
      title: "log das revisões",
      agent: "teo",
      folder: project.folder,
      round: 1,
      state: "changes",
      blockers: 1,
      at: "string",
    });
    const times = body.reviews.map((entry) => Date.parse(String(entry.at)));
    assert.deepEqual(times, [...times].sort((a, b) => b - a), "da mais recente para a mais antiga");

    const detail = await t.api<Record<string, unknown>>(`/reviews/${review}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.verdictRound, 1);
    assert.deepEqual(detail.body.items, [
      { id: "E1", expected: "app.ts exporta x = 2.", pending: false, result: "nao_atendido", evidence: "o x ainda é 1" },
      { id: "E2", expected: "pendente: o x pode ser 3?", pending: true, result: "pendente", evidence: null },
    ]);
    assert.deepEqual(
      (detail.body.rounds as Record<string, unknown>[]).map((entry) => [entry.round, entry.commit, entry.state, entry.blockers, entry.error]),
      [[1, commit, "changes", 1, null]],
    );
    assert.deepEqual((detail.body.findings as Record<string, unknown>[]).map((entry) => [entry.id, entry.level, entry.status]), [["A1", "bloqueia", "open"]]);
    assert.equal((await t.api(`/reviews/9999`)).status, 404);
    assert.equal((await t.api(`/reviews/abc`)).status, 400);
  });
});

describe("o aviso da revisão presa aponta para onde está o veredito", () => {
  it("no grupo: aponta para o grupo, e a pessoa escrevendo lá não o fecha; uma rodada na conversa direta move o mesmo item; a aprovada fecha", async () => {
    const project = projectRepo("projeto-aviso-grupo");
    const expectation = await register("lia", project.folder, "presa no grupo");
    await t.api("/groups", { body: { slug: "obra-revisao", folder: project.folder, members: ["lia"] } });
    const group = await getGroup(t.db, "obra-revisao");
    const lia = await ensureAgentRow(t.db, "lia");
    const direct = await mainConversation(t.db, lia.id);
    const [review] = await t.db
      .insert(reviews)
      .values({ expectationNumber: expectation, agentId: lia.id, agentSlug: "lia", folder: project.folder, sessionId: crypto.randomUUID() })
      .returning();
    const commit = project.commit("muda");
    const roundRow = (n: number, conversationId: string, verdictStatus: "mudancas" | "aprovado", delivery: "done" | "owed") => ({
      reviewNumber: review!.number,
      round: n,
      expectationVersion: 1,
      commit,
      base: project.base,
      request: "x",
      tested: "y",
      conversationId,
      status: "done" as const,
      verdict: (verdictStatus === "aprovado"
        ? verdict(commit, n, { status: "aprovado", expectativa: [{ id: "E1", resultado: "atendido" }, { id: "E2", resultado: "pendente" }], achados: [] })
        : verdict(commit, n)) as never,
      verdictStatus,
      blockers: verdictStatus === "aprovado" ? 0 : 1,
      delivery,
      findingsRecorded: true,
      finishedAt: new Date(),
    });
    const open = () => t.db.select().from(attention).where(and(eq(attention.kind, "review_decision"), eq(attention.reviewNumber, review!.number), isNull(attention.resolvedAt)));
    await t.db.insert(reviewRounds).values([roundRow(1, direct.id, "mudancas", "done"), roundRow(2, direct.id, "mudancas", "done")]);

    // A rodada 3 foi pedida no grupo: o veredito entra lá, e o item aponta para lá.
    setScript({ lia: "lia leu no grupo" });
    await t.db.insert(reviewRounds).values(roundRow(3, group.conversationId, "mudancas", "owed"));
    await t.neoterm.reviews.recover();
    await waitFor(async () => (await roundOf(review!.number, 3)).delivery === "done", 15_000);
    const [item] = await open();
    assert.equal(item?.groupId, group.id);
    assert.ok(item?.text.endsWith("A decisão é sua: o último veredito está no grupo #obra-revisao."), item?.text);
    const shown = (await t.neoterm.state()).attention.find((entry) => entry.id === item!.id);
    assert.deepEqual([shown?.group, shown?.agent], ["obra-revisao", "lia"], "enter abre o grupo");
    await waitFor(async () => !(await t.neoterm.state()).groups.find((entry) => entry.slug === "obra-revisao")?.busy, 15_000);

    // A pessoa escreve no grupo: o item continua.
    setScript({ lia: "lia respondeu à pessoa" });
    await t.api("/groups/obra-revisao/messages", { body: { text: "vou pensar na revisão" } });
    await waitFor(async () => !(await t.neoterm.state()).groups.find((entry) => entry.slug === "obra-revisao")?.busy, 15_000);
    assert.deepEqual((await open()).map((entry) => entry.id), [item!.id]);

    // A rodada 4 foi pedida na conversa direta: o mesmo item, agora apontando para ela.
    setScript({ lia: "lia leu na conversa" });
    await t.db.insert(reviewRounds).values(roundRow(4, direct.id, "mudancas", "owed"));
    await t.neoterm.reviews.recover();
    await waitFor(async () => (await roundOf(review!.number, 4)).delivery === "done", 15_000);
    const [moved, ...more] = await open();
    assert.equal(more.length, 0);
    assert.equal(moved?.id, item!.id);
    assert.equal(moved?.groupId, null);
    assert.ok(moved?.text.endsWith("o último veredito está na conversa de lia."), moved?.text);

    // Aprovada na rodada 5: fecha.
    await t.db.insert(reviewRounds).values(roundRow(5, direct.id, "aprovado", "owed"));
    await t.neoterm.reviews.recover();
    await waitFor(async () => (await roundOf(review!.number, 5)).delivery === "done", 15_000);
    assert.equal((await open()).length, 0);
    await waitFor(() => t.neoterm.core.engine.running.length === 0, 15_000);
  });
});

/** A TUI de verdade sobre o motor de teste, com o que os testes da tela usam. */
function openTui(cwd: string) {
  const ui = render(h(App, { api: httpApi(t.base), cwd, readClipboardImage: async () => null }));
  const frame = () => ui.lastFrame() ?? "";
  const seen = (pattern: RegExp | string, timeoutMs = 8000) =>
    waitFor(() => (typeof pattern === "string" ? frame().includes(pattern) : pattern.test(frame())), timeoutMs).catch(() => {
      throw new Error(`não apareceu na tela: ${pattern}\n---\n${frame()}`);
    });
  const press = async (...keys: string[]) => {
    for (const key of keys) {
      ui.stdin.write(key);
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
  };
  return { frame, seen, press, write: (key: string) => ui.stdin.write(key), unmount: () => ui.unmount() };
}

/** A coluna em que começa o texto de uma linha da tela, depois da lateral (o "│"). */
function textColumn(line: string): number {
  const bar = line.indexOf("│");
  const content = line.slice(bar + 1);
  return bar + 1 + (content.length - content.trimStart().length);
}

describe("a tela de revisões", () => {
  it("abre pela tecla e pelo comando, mostra a lista e o detalhe, e se atualiza sozinha", async () => {
    const project = projectRepo("projeto-tela");
    const expectation = await register("teo", project.folder, "a tela de revisões");
    const commit = project.commit("muda");
    const changes = verdict(commit, 1, {
      expectativa: [
        { id: "E1", resultado: "nao_atendido", evidencia: "o x ainda é 1 no app.ts" },
        { id: "E2", resultado: "pendente" },
      ],
      achados: [
        { id: "A1", nivel: "bloqueia", angulo: "bugs", local: "app.ts:1", achado: "o x continua 1" },
        { id: "A2", nivel: "sugestao", angulo: "testes", achado: "falta o teste" },
      ],
    });
    await round("teo", { expectation, commit, base: project.base, request: "x", tested: "y" }, answer(changes), "teo leu a tela");
    const review = (await reviewOf(expectation)).number;

    const { frame, seen, press, unmount } = openTui(project.folder);
    try {
      await seen("AGENTES");
      // Pelo comando.
      await press(":reviews");
      await press("\r");
      await seen("◆ revisões");
      await seen(new RegExp(`› ${review}  a tela de revisões`));
      // A janela do teste tem 100 colunas: o fim da linha (o projeto) é cortado.
      await seen(/rodada 1 · mudanças \(1 bloqueia\) · hoje \d\d:\d\d · teo · projeto-/);
      await seen("↑↓ escolhe · enter abre · esc lateral");
      // O detalhe.
      await press("\r");
      await seen("EXPECTATIVA · veredito da rodada 1");
      await seen(/✗ E1 app\.ts exporta x = 2\./);
      await seen("o x ainda é 1 no app.ts");
      await seen(/· E2 pendente: o x pode ser 3\? \(pendente\)/);
      await seen("RODADAS");
      await seen(new RegExp(` 1  ${commit.slice(0, 7)}  mudanças \\(1 bloqueia\\)`));
      await seen("ACHADOS ABERTOS");
      await seen("A1 · bloqueia · bugs · app.ts:1");
      await seen("A2 · sugestao · testes");
      // esc volta à lista; de novo, à lateral; a tecla v abre de novo.
      await press("\x1b");
      await seen("↑↓ escolhe · enter abre · esc lateral");
      await press("\x1b");
      await seen("↑↓ enter abre · e edita");
      await press("v");
      await seen("↑↓ escolhe · enter abre · esc lateral");
      // Com a tela aberta, um pedido novo aparece sozinho, no topo; o cursor, que ninguém mexeu,
      // continua na revisão que marcava.
      const another = await register("lia", project.folder, "pedido com a tela aberta");
      const next = project.commit("outra");
      await round("lia", { expectation: another, commit: next, base: project.base, request: "x", tested: "y" }, answer(verdict(next, 1)), "lia leu com a tela aberta");
      const newer = (await reviewOf(another)).number;
      await seen(new RegExp(`  ${newer}  pedido com a tela aberta`));
      await seen(/rodada 1 · mudanças \(1 bloqueia\) · hoje \d\d:\d\d · lia · projeto-/);
      await seen(new RegExp(`› ${review}  a tela de revisões`));
      assert.doesNotMatch(frame(), new RegExp(`› ${newer}  `));
      const lines = frame().split("\n");
      assert.ok(
        lines.findIndex((line) => line.includes(`${newer}  pedido com a tela aberta`)) < lines.findIndex((line) => line.includes(`${review}  a tela de revisões`)),
        "a nova fica acima",
      );
      // ↑ marca a nova; enter abre a marcada.
      await press("\x1b[A");
      await seen(new RegExp(`› ${newer}  pedido com a tela aberta`));
      await press("\r");
      await seen(new RegExp(`revisões  · revisão ${newer} · lia`));
    } finally {
      unmount();
    }
  });

  it("no detalhe, as linhas de continuação de um item longo, os sub-itens e a evidência ficam alinhados sob o texto", async () => {
    const project = projectRepo("projeto-recuo");
    const long = `**Objetivo.** Ver o recuo dos itens longos.

**Resultados esperados.**
- E1. Um item longo, que quebra em várias linhas na tela de revisões porque tem texto demais para caber numa linha só da janela, e ainda tem sub-itens:
  - o primeiro sub-item;
  - o segundo sub-item.
- E2. Um item curto.

**Como verificar.**
- E1. Abrir a tela.
- E2. Abrir a tela.

**Fora de escopo.** O resto.
`;
    setScript({ teo: call("register_expectation", { title: "recuo dos itens", folder: project.folder, text: long }) });
    const expectation = Number(/Expectativa (\d+) registrada/.exec((await t.neoterm.chat("teo", "registra")).text)![1]);
    const commit = project.commit("muda");
    const evidence = "uma evidência comprida o bastante para quebrar em mais de uma linha na janela do teste, alinhada sob o texto do item";
    const value = verdict(commit, 1, {
      expectativa: [
        { id: "E1", resultado: "nao_atendido", evidencia: evidence },
        { id: "E2", resultado: "atendido", evidencia: "ok" },
      ],
    });
    await round("teo", { expectation, commit, base: project.base, request: "x", tested: "y" }, answer(value), "teo leu o recuo");
    const review = (await reviewOf(expectation)).number;

    const { frame, seen, press, unmount } = openTui(project.folder);
    try {
      await seen("AGENTES");
      await press("\x1b");
      await seen("↑↓ enter abre · e edita");
      await press("v");
      await seen(new RegExp(`› ${review}  recuo dos itens`));
      await press("\r");
      await seen("EXPECTATIVA · veredito da rodada 1");
      await seen("o segundo sub-item.");
      const lines = frame().split("\n");
      const first = lines.findIndex((line) => line.includes("✗ E1 Um item longo"));
      assert.ok(first >= 0, frame());
      const column = lines[first]!.indexOf("Um item longo");
      // Do texto do E1 até o E2: a continuação, os sub-itens e a evidência começam na mesma coluna.
      const last = lines.findIndex((line) => line.includes("✓ E2 Um item curto"));
      const block = lines.slice(first + 1, last);
      assert.ok(block.length >= 5, `o E1 ocupa várias linhas\n${frame()}`);
      for (const line of block) assert.equal(textColumn(line), column, `alinhada sob o texto:\n${line}\n---\n${frame()}`);
      assert.ok(block.some((line) => line.includes("- o primeiro sub-item;")));
      assert.ok(block.some((line) => line.includes("uma evidência comprida")));
    } finally {
      unmount();
    }
  });
});

describe("as checagens na tela", () => {
  let waiting: { review: number; expectation: number; check: number; commit: string };
  let refused: { review: number; expectation: number; check: number; commit: string };

  before(async () => {
    // Gravadas à mão: uma revisão só com a checagem rodando (sem rodada ainda) e uma com a rodada 1 e
    // a checagem antes da rodada 2 recusada.
    const teo = await ensureAgentRow(t.db, "teo");
    const conversation = await mainConversation(t.db, teo.id);
    const folder = makeFolder("projeto-checagens");
    const seed = async (title: string) => {
      const [expectation] = await t.db.insert(expectations).values({ title, folder, agentId: teo.id, agentSlug: "teo" }).returning();
      await t.db.insert(expectationVersions).values({ number: expectation!.number, version: 1, text: "- E1. A checagem passa.", items: [{ id: "E1", expected: "A checagem passa.", verify: "Rodar a checagem.", pending: false }] });
      const [review] = await t.db
        .insert(reviews)
        .values({ expectationNumber: expectation!.number, agentId: teo.id, agentSlug: "teo", folder, sessionId: crypto.randomUUID() })
        .returning();
      return { expectation: expectation!.number, review: review!.number };
    };
    const request = { expectationVersion: 1, base: "b".repeat(40), request: "x", tested: "y", conversationId: conversation.id, command: "#!/bin/bash\nnpm test\n" };
    const first = await seed("checagem rodando");
    const [running] = await t.db
      .insert(reviewChecks)
      .values({ ...request, reviewNumber: first.review, round: 1, commit: "1".repeat(40), status: "running", attempts: 1, startedAt: new Date() })
      .returning();
    waiting = { ...first, check: running!.id, commit: running!.commit };
    const second = await seed("checagem recusada");
    const at = new Date(Date.now() - 60_000);
    await t.db.insert(reviewRounds).values({
      reviewNumber: second.review,
      round: 1,
      expectationVersion: 1,
      commit: "2".repeat(40),
      base: "b".repeat(40),
      request: "x",
      tested: "y",
      conversationId: conversation.id,
      status: "done",
      verdictStatus: "mudancas",
      blockers: 1,
      delivery: "done",
      findingsRecorded: true,
      createdAt: at,
      startedAt: at,
      finishedAt: at,
    });
    const started = new Date(Date.now() - 3000);
    const [failed] = await t.db
      .insert(reviewChecks)
      .values({ ...request, reviewNumber: second.review, round: 2, commit: "3".repeat(40), status: "failed", exitCode: 3, output: "FALHOU", delivery: "done", attempts: 1, startedAt: started, finishedAt: new Date() })
      .returning();
    refused = { ...second, check: failed!.id, commit: failed!.commit };
  });

  it("GET /reviews e /reviews/<n>: a checagem em campos próprios; round e state ficam com os valores de antes", async () => {
    const list = (await t.api<{ reviews: Record<string, unknown>[] }>("/reviews")).body.reviews;
    const states = new Set(["queued", "running", "approved", "changes", "failed"]);
    for (const entry of list) assert.ok(states.has(String(entry.state)) && Number.isInteger(entry.round), `formato de antes: ${JSON.stringify(entry)}`);
    const pick = (number: number) => list.find((entry) => entry.number === number)!;
    const check = (entry: Record<string, unknown>) => {
      const { requestedAt: _, startedAt: __, finishedAt: ___, ...rest } = entry.check as Record<string, unknown>;
      return rest;
    };
    assert.deepEqual([pick(waiting.review).round, pick(waiting.review).state, pick(waiting.review).blockers], [1, "queued", null], "sem rodada: a que a checagem guarda, na fila");
    assert.deepEqual(check(pick(waiting.review)), { id: waiting.check, round: 1, commit: waiting.commit, state: "running", exitCode: null, timedOut: false, error: null, log: checkLog(waiting.check) });
    assert.deepEqual([pick(refused.review).round, pick(refused.review).state, pick(refused.review).blockers], [1, "changes", 1], "a última rodada");
    assert.deepEqual(check(pick(refused.review)), { id: refused.check, round: 2, commit: refused.commit, state: "failed", exitCode: 3, timedOut: false, error: null, log: checkLog(refused.check) });

    const detail = (await t.api<Record<string, unknown>>(`/reviews/${waiting.review}`)).body;
    assert.deepEqual(detail.rounds, []);
    assert.deepEqual((detail.checks as Record<string, unknown>[]).map((entry) => [entry.id, entry.state]), [[waiting.check, "running"]]);
    assert.deepEqual(detail.items, [{ id: "E1", expected: "A checagem passa.", pending: false, result: null, evidence: null }], "a expectativa da versão da checagem, sem veredito");
    assert.equal(detail.verdictRound, null);
  });

  it("a lista e o detalhe mostram a checagem: rodando, recusada com a saída, e a seção CHECAGENS", async () => {
    const { seen, press, unmount, frame } = openTui(makeFolder("tela-checagens"));
    try {
      await seen("AGENTES");
      await press("\x1b");
      await seen("↑↓ enter abre · e edita");
      await press("v");
      // A janela do teste tem 100 colunas: o fim da linha (o projeto) é cortado.
      await seen(new RegExp(`${waiting.review}  checagem rodando\\s*\\n.*│\\s+checagem antes da rodada 1 · rodando · hoje \\d\\d:\\d\\d · teo · proj`));
      await seen(new RegExp(`${refused.review}  checagem recusada\\s*\\n.*│\\s+checagem antes da rodada 2 · recusada \\(saída 3\\) · hoje \\d\\d:\\d\\d`));
      // O detalhe da recusada: a rodada 1 e a checagem antes da 2.
      for (let step = 0; step < 4 && !new RegExp(`› ${refused.review}  `).test(frame()); step++) await press("\x1b[B");
      await seen(new RegExp(`› ${refused.review}  checagem recusada`));
      await press("\r");
      await seen(/Rodada 1: mudanças \(1 bloqueia\)/);
      await seen(/Checagem antes da rodada 2: recusada \(saída 3\) · hoje \d\d:\d\d/);
      await seen("CHECAGENS · antes da rodada");
      await seen(new RegExp(` 2  3333333  recusada \\(saída 3\\) · \\d+ s · hoje \\d\\d:\\d\\d`));
      // O caminho do log de teste é longo e quebra na janela; o de verdade é ~/.neoterm/checks/<n>.log.
      await seen("saída inteira: ");
      assert.ok(frame().replace(/\s*\n[^│\n]*│\s*/g, "").includes(`saída inteira: ${checkLog(refused.check)}`), frame());
      await seen(new RegExp(` 1  2222222  mudanças \\(1 bloqueia\\)`));
      // A sem rodada: só a checagem, e nenhuma rodada.
      await press("\x1b");
      // A recusada é o movimento mais recente: fica acima da que está rodando.
      for (let step = 0; step < 4 && !new RegExp(`› ${waiting.review}  `).test(frame()); step++) await press("\x1b[B");
      await seen(new RegExp(`› ${waiting.review}  checagem rodando`));
      await press("\r");
      await seen(/Checagem antes da rodada 1: rodando · hoje \d\d:\d\d/);
      await seen(new RegExp(` 1  1111111  rodando · hoje \\d\\d:\\d\\d`));
      await seen("RODADAS");
      await seen(" nenhuma ainda");
      assert.doesNotMatch(frame(), /Rodada 1:/);
    } finally {
      unmount();
    }
  });
});

describe("o detalhe com o texto de verdade", () => {
  // O E1 da expectativa 1 e a evidência dele, como o motor publicado os devolve (GET /reviews/1, em
  // 30/11/2026). Numa janela de 100 colunas, o detalhe tem 64 de largura (a da tela, menos a lateral).
  const E1 = [
    "Cada achado vira um registro por revisão, pelo id que o revisor deu:",
    "- a rodada 1 termina com A1 (bloqueia, ângulo bugs, regra hw.testes.x, local app.ts:1) e A2 (sugestão, testes): dois registros abertos, vistos na rodada 1, com nível, ângulo, regra, local, achado, evidência e sugestão;",
    '- a rodada 2 traz A2 de novo, A1 em "anteriores" como resolvido e um A3 novo: A1 fica resolvido na rodada 2; A2 continua um registro só, aberto, visto até a rodada 2; A3 abre na rodada 2;',
    '- a rodada 3 aprova sem A2 e sem A3, com A3 em "anteriores" como resolvido: A3 fica resolvido na rodada 3, e A2, não repetido na rodada 3;',
    "- uma rodada que termina sem veredito não muda nenhum registro.",
  ].join("\n");
  const EVIDENCE =
    "test/review-log.test.ts 'o registro dos achados' (rodadas 1-3, sem veredito) passa; findingStatements em src/review/findings.ts lido: upsert pelo id, resolvido via anteriores, dropped pelo notInArray; suíte 339/339";

  it("a marca e o id não encolhem, e nenhuma linha quebrada do item ou da evidência ganha um espaço a mais", () => {
    const detail = {
      number: 1,
      expectation: 1,
      title: "Parte 4 da ferramenta de revisão: log, tela e achados consultáveis",
      agent: "neoterm-leaders",
      folder: "/x/neoterm",
      round: 1,
      state: "approved" as const,
      blockers: 0,
      at: new Date().toISOString(),
      version: 1,
      verdictRound: 1,
      items: [
        { id: "E1", expected: E1, pending: false, result: "atendido", evidence: EVIDENCE },
        { id: "E2", expected: "Um item curto.", pending: false, result: "atendido", evidence: "ok" },
      ],
      rounds: [],
      findings: [],
    };
    const ui = render(h(Box, { width: 64 }, renderReviewDetail(detail, { width: 64, timeZone: "America/Sao_Paulo", now: new Date() })));
    const lines = (ui.lastFrame() ?? "").split("\n");
    ui.unmount();
    const screen = lines.join("\n");
    const first = lines.findIndex((line) => line.includes("E1"));
    assert.match(lines[first] ?? "", /^ ✓ E1 Cada achado vira/, `o espaço depois do id:\n${screen}`);
    const column = lines[first]!.indexOf("Cada achado");
    const last = lines.findIndex((line) => line.includes("✓ E2 Um item curto."));
    const block = lines.slice(first + 1, last);
    assert.ok(block.length >= 12, `o E1 e a evidência ocupam várias linhas:\n${screen}`);
    for (const line of block) assert.equal(line.length - line.trimStart().length, column, `alinhada sob o texto, sem espaço a mais:\n${line}\n---\n${screen}`);
    assert.ok(block.some((line) => line.trim().startsWith("- uma rodada que termina sem veredito")));
    assert.ok(block.some((line) => line.trim().startsWith("test/review-log.test.ts 'o registro dos achados'")));
  });
});

describe("a lista mostra todas as revisões", () => {
  const OLD = 105;
  // As revisões com rodada ou com checagem: no fluxo real, a revisão nasce com a rodada 1 ou com a
  // checagem antes dela; neste arquivo, alguns testes gravam revisões sem nenhuma das duas, que a
  // lista não mostra.
  const withRounds = async () =>
    new Set([
      ...(await t.db.select({ number: reviewRounds.reviewNumber }).from(reviewRounds)).map((row) => row.number),
      ...(await t.db.select({ number: reviewChecks.reviewNumber }).from(reviewChecks)).map((row) => row.number),
    ]).size;
  before(async () => {
    // 105 revisões antigas, gravadas à mão, com a atividade em janeiro: ficam no fim da lista.
    const lia = await ensureAgentRow(t.db, "lia");
    const conversation = await mainConversation(t.db, lia.id);
    const folder = makeFolder("projeto-antigas");
    for (let n = 1; n <= OLD; n++) {
      const [expectation] = await t.db.insert(expectations).values({ title: `antiga ${n}`, folder, agentId: lia.id, agentSlug: "lia" }).returning();
      const [review] = await t.db
        .insert(reviews)
        .values({ expectationNumber: expectation!.number, agentId: lia.id, agentSlug: "lia", folder, sessionId: crypto.randomUUID() })
        .returning();
      const at = new Date(Date.UTC(2026, 0, 1, 12, n));
      await t.db.insert(reviewRounds).values({
        reviewNumber: review!.number,
        round: 1,
        expectationVersion: 1,
        commit: "c".repeat(40),
        base: "c".repeat(40),
        request: "x",
        tested: "y",
        conversationId: conversation.id,
        status: "done",
        verdictStatus: "aprovado",
        blockers: 0,
        delivery: "done",
        findingsRecorded: true,
        createdAt: at,
        startedAt: at,
        finishedAt: at,
      });
    }
  });

  it("GET /reviews devolve todas; com limit, só as mais recentes; limit inválido é recusado", async () => {
    const total = await withRounds();
    assert.ok(total > 100 + 5);
    const all = (await t.api<{ reviews: { number: number; title: string; at: string }[] }>("/reviews")).body.reviews;
    assert.equal(all.length, total);
    assert.equal(all.at(-1)?.title, "antiga 1", "a mais antiga no fim");
    const three = (await t.api<{ reviews: { number: number }[] }>("/reviews?limit=3")).body.reviews;
    assert.deepEqual(three.map((entry) => entry.number), all.slice(0, 3).map((entry) => entry.number));
    for (const bad of ["0", "-2", "abc", "1.5"]) assert.equal((await t.api(`/reviews?limit=${bad}`)).status, 400, bad);
  });

  it("a tela diz o total, e descendo o cursor chega à mais antiga", async () => {
    const total = await withRounds();
    const oldest = (await t.api<{ reviews: { number: number }[] }>("/reviews")).body.reviews.at(-1)!.number;
    const { seen, press, write, unmount } = openTui(makeFolder("tela-todas"));
    try {
      await seen("AGENTES");
      await press("\x1b");
      await seen("↑↓ enter abre · e edita");
      await press("v");
      await seen(`${total} revisões`);
      for (let step = 0; step < total + 5; step++) write("\x1b[B");
      await seen(new RegExp(`› ${oldest}  antiga 1\n`));
    } finally {
      unmount();
    }
  });
});

describe("a migration", () => {
  it("só cria a tabela dos achados e acrescenta a marca nas rodadas", () => {
    const migration = readFileSync(new URL("../drizzle/0006_achados.sql", import.meta.url), "utf8");
    const statements = migration.split("--> statement-breakpoint").map((statement) => statement.trim()).filter(Boolean);
    assert.equal(statements.length, 3);
    assert.match(statements[0]!, /^CREATE TABLE `review_findings` \(/);
    assert.match(statements[0]!, /FOREIGN KEY \(`review_number`\) REFERENCES `reviews`\(`number`\) ON UPDATE no action ON DELETE cascade/);
    assert.equal(statements[1], "CREATE INDEX `review_findings_found_idx` ON `review_findings` (`found_at`);");
    assert.equal(statements[2], "ALTER TABLE `review_rounds` ADD `findings_recorded` integer DEFAULT false NOT NULL;");
  });
});
