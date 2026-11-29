import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { argOf, FAKE_STATE, fakeCalls, makeAgent, setScript, startNeoterm, type TestNeoterm, waitFor } from "./harness.ts";
import { answer, call, EXPECTATION, projectRepo, skillsRepo, verdict } from "./review-helpers.ts";

const { readSettings, writeSettings } = await import("../src/config.ts");
const { reviewRounds, reviews } = await import("../src/db/schema.ts");
const { ensureAgentRow, mainConversation } = await import("../src/store/conversations.ts");
const { REVIEW_TURN_LIMIT_MS } = await import("../src/review/reviews.ts");
const { agentProcesses } = await import("../src/processes.ts");
const { and, eq } = await import("drizzle-orm");

/*
 * O revisor que não termina e a queda no meio da correção: o teto de um turno do revisor, e a marca
 * de "correção respondida" gravada junto com a resposta corrigida. Os motores de teto curto sobem
 * aqui mesmo, sobre o banco deste arquivo.
 */

let t: TestNeoterm;
let settings: Awaited<ReturnType<typeof readSettings>>;
before(async () => {
  t = await startNeoterm();
  settings = await readSettings();
  await writeSettings({ ...settings, skills: skillsRepo() });
  for (const slug of ["rui", "sol", "tom", "val", "uma", "xavi", "yara"]) await makeAgent(slug, {});
});
after(async () => {
  await writeSettings(settings);
  await t.close();
});

type Message = { author: string; text: string; meta: { delivery?: { from: string; title: string } } };
const messagesOf = async (slug: string) => (await t.api<{ messages: Message[] }>(`/agents/${slug}/messages?limit=200`)).body.messages;
const reviewerCalls = () => fakeCalls().filter((entry) => entry.agent === "revisor");
const roundOf = async (review: number, round: number) =>
  (await t.db.select().from(reviewRounds).where(and(eq(reviewRounds.reviewNumber, review), eq(reviewRounds.round, round))))[0]!;
const reviewOf = async (expectation: number) => (await t.db.select().from(reviews).where(eq(reviews.expectationNumber, expectation)))[0]!;
const idle = (motor: TestNeoterm) => waitFor(() => motor.neoterm.core.engine.running.length === 0, 20_000);

/** O agente registra a expectativa (num motor qualquer: é só banco) e devolve o número. */
async function register(agent: string, folder: string, title: string): Promise<number> {
  setScript({ [agent]: call("register_expectation", { title, folder, text: EXPECTATION }) });
  const outcome = await t.neoterm.chat(agent, "registra");
  return Number(/Expectativa (\d+) registrada/.exec(outcome.text)![1]);
}

describe("o teto de um turno do revisor", () => {
  const LIMIT = 5000;
  const OVERTIME = "o revisor passou de 5 s neste turno e foi encerrado";
  let limited: TestNeoterm;
  before(async () => {
    limited = await startNeoterm({ reviewTurnMs: LIMIT });
  });
  after(() => limited.close());

  it("o teto é de 2 h", () => {
    assert.equal(REVIEW_TURN_LIMIT_MS, 2 * 3_600_000);
  });

  it("o turno que passa do teto é encerrado, a rodada falha com o motivo e a falha é entregue; a que esperava começa depois", async () => {
    const project = projectRepo("projeto-teto");
    const authors = ["rui", "sol", "tom"] as const;
    const numbers: Record<string, number> = {};
    for (const slug of authors) numbers[slug] = await register(slug, project.folder, `teto de ${slug}`);
    const commit = project.commit("muda");
    const request = (slug: string) => call("request_review", { expectation: numbers[slug], commit, base: project.base, request: "x", tested: "y" });
    // O revisor não termina: dorme muito mais que o teto.
    setScript({ rui: [request("rui"), "rui leu"], sol: [request("sol"), "sol leu"], tom: [request("tom"), "tom leu"], revisor: "!dormir 60000\nnunca chega" });
    const responses: string[] = [];
    for (const slug of authors) responses.push((await limited.neoterm.chat(slug, "pede a revisão")).text);
    assert.ok(responses[2]!.endsWith("Há 2 revisões na frente; a sua começa quando uma delas terminar."), responses[2]!);
    const numbersOf = await Promise.all(authors.map(async (slug) => (await reviewOf(numbers[slug]!)).number));
    // Enquanto roda, o processo do revisor existe.
    await waitFor(async () => (await agentProcesses(`revisor-${numbersOf[0]}`)).length > 0);

    await waitFor(async () => (await Promise.all(numbersOf.map((n) => roundOf(n, 1)))).every((round) => round.delivery === "done"), 30_000);
    await idle(limited);
    const [rui, sol, tom] = await Promise.all(numbersOf.map((n) => roundOf(n, 1)));
    for (const round of [rui!, sol!, tom!]) {
      assert.deepEqual([round.status, round.error, round.verdict, round.verdictStatus], ["failed", OVERTIME, null, null]);
    }
    // A que esperava começou quando uma presa estourou, e o teto dela contou do começo dela.
    assert.ok(tom!.startedAt!.getTime() >= Math.min(rui!.finishedAt!.getTime(), sol!.finishedAt!.getTime()));
    assert.ok(tom!.finishedAt!.getTime() - tom!.startedAt!.getTime() >= LIMIT);
    // Os processos do revisor morreram.
    for (const n of numbersOf) assert.deepEqual(await agentProcesses(`revisor-${n}`), [], `o revisor da revisão ${n} morreu`);
    // A falha chegou a cada autor.
    for (const slug of authors) {
      const note = (await messagesOf(slug)).filter((message) => message.meta.delivery?.from === "revisor").at(-1)!;
      assert.equal(note.meta.delivery?.title, `Revisão da expectativa ${numbers[slug]}, rodada 1: falhou`);
      assert.equal(note.text, `teto de ${slug} · commit ${commit.slice(0, 7)}. A revisão não terminou: ${OVERTIME}.`);
      const wake = fakeCalls().filter((entry) => entry.agent === slug).at(-1)!;
      assert.match(wake.prompt, new RegExp(`Peça de novo com request_review \\(expectativa ${numbers[slug]}\\) se ainda precisar`));
    }
  });

  it("um revisor que já respondeu e segue trabalhando também estoura: a resposta não vira veredito", async () => {
    const project = projectRepo("projeto-teto-resposta");
    const expectation = await register("val", project.folder, "respondeu e seguiu");
    const commit = project.commit("muda");
    const approved = verdict(commit, 1, {
      status: "aprovado",
      expectativa: [
        { id: "E1", resultado: "atendido", evidencia: "x = 2" },
        { id: "E2", resultado: "pendente" },
      ],
      achados: [],
    });
    // Responde com um veredito aprovado, mas deixa um subagente em segundo plano que não termina a tempo.
    setScript({
      val: [call("request_review", { expectation, commit, base: project.base, request: "x", tested: "y" }), "val leu"],
      revisor: `!subagente angulo-lento | 1 | 60000 | fundo\n${answer(approved)}`,
    });
    await limited.neoterm.chat("val", "pede a revisão");
    const review = (await reviewOf(expectation)).number;
    await waitFor(async () => (await roundOf(review, 1)).delivery === "done", 20_000);
    await idle(limited);
    const round = await roundOf(review, 1);
    assert.deepEqual([round.status, round.error, round.verdictStatus, round.output], ["failed", OVERTIME, null, null]);
    assert.equal((await t.api(`/reviews/approved/${commit}`)).status, 404, "a trava continua fechada");
  });

  it("parar o motor no meio de um turno deixa a rodada para o próximo início, sem contar como estouro", async () => {
    const stopping = await startNeoterm({ reviewTurnMs: 3000 });
    const project = projectRepo("projeto-teto-parada");
    const expectation = await register("rui", project.folder, "parada no meio");
    const commit = project.commit("muda");
    setScript({ rui: [call("request_review", { expectation, commit, base: project.base, request: "x", tested: "y" })], revisor: "!dormir 60000\nnunca chega" });
    const before = reviewerCalls().length;
    try {
      await stopping.neoterm.chat("rui", "pede a revisão");
      await waitFor(() => reviewerCalls().length > before);
      // Só o motor para; o banco fica aberto, para ver se a parada grava alguma coisa na rodada.
      stopping.neoterm.stop();
      // Passado o teto, nada mudou: a rodada continua "rodando", para o próximo início.
      await new Promise((resolve) => setTimeout(resolve, 3500));
    } finally {
      await stopping.close();
    }
    const review = (await reviewOf(expectation)).number;
    const round = await roundOf(review, 1);
    assert.deepEqual([round.status, round.error, round.finishedAt, round.delivery], ["running", null, null, "none"]);
    // Sai, para nenhum motor deste arquivo retomá-la.
    await t.db.delete(reviews).where(eq(reviews.number, review));
  });
});

describe("a correção do veredito sobrevive a uma queda", () => {
  it("enquanto o revisor responde à correção, a rodada está como não respondida; a marca vai junto com a resposta corrigida", async () => {
    const project = projectRepo("projeto-correcao");
    const expectation = await register("uma", project.folder, "correção em andamento");
    const commit = project.commit("muda");
    const incoherent = answer(verdict(commit, 1, { status: "aprovado" }), "Primeira resposta.");
    const corrected = answer(verdict(commit, 1), "Corrigido.");
    setScript({
      uma: [call("request_review", { expectation, commit, base: project.base, request: "x", tested: "y" }), "uma leu"],
      revisor: [incoherent, `!dormir 1500\n${corrected}`],
    });
    await t.neoterm.chat("uma", "pede a revisão");
    const review = (await reviewOf(expectation)).number;
    await waitFor(() => reviewerCalls().some((entry) => entry.prompt.startsWith("O bloco hw-veredito da rodada 1 não está certo")));
    const during = await roundOf(review, 1);
    assert.deepEqual([during.status, during.correctionAsked, during.output], ["running", false, incoherent]);
    await waitFor(async () => (await roundOf(review, 1)).delivery === "done", 15_000);
    await idle(t);
    const done = await roundOf(review, 1);
    assert.deepEqual([done.status, done.correctionAsked, done.output, done.verdictStatus], ["done", true, corrected, "mudancas"]);
  });

  it("ao ligar depois de uma queda: sem a correção respondida, ela é pedida de novo na mesma sessão; respondida e ainda errada, a rodada falha sem chamar o revisor", async () => {
    const make = async (author: string, title: string, round: Partial<typeof reviewRounds.$inferInsert>) => {
      const project = projectRepo(`projeto-${title}`);
      const number = await register(author, project.folder, title);
      const commit = project.commit("muda");
      const agent = await ensureAgentRow(t.db, author);
      const sessionId = crypto.randomUUID();
      mkdirSync(join(FAKE_STATE, "sessions"), { recursive: true });
      writeFileSync(join(FAKE_STATE, "sessions", `${sessionId}.json`), JSON.stringify(["o pedido da rodada 1", "a resposta errada"]));
      const [review] = await t.db
        .insert(reviews)
        .values({ expectationNumber: number, agentId: agent.id, agentSlug: author, folder: project.folder, sessionId, sessionStarted: true })
        .returning();
      const output = answer(verdict(commit, 1, { status: "aprovado" }), "Resposta errada.");
      await t.db.insert(reviewRounds).values({
        reviewNumber: review!.number,
        round: 1,
        expectationVersion: 1,
        commit,
        base: project.base,
        request: "x",
        tested: "y",
        conversationId: (await mainConversation(t.db, agent.id)).id,
        status: "running",
        attempts: 1,
        promptSent: true,
        output,
        ...round,
      });
      return { review: review!, commit };
    };
    // O que uma queda deixa no banco: a correção pedida e sem resposta; e a correção respondida, ainda errada.
    const unanswered = await make("xavi", "correcao-sem-resposta", { correctionAsked: false });
    const answered = await make("yara", "correcao-respondida", { correctionAsked: true });
    setScript({ revisor: answer(verdict(unanswered.commit, 1), "Corrigido depois da queda."), xavi: "xavi leu", yara: "yara leu" });

    const before = reviewerCalls().length;
    const restarted = await startNeoterm();
    try {
      await restarted.neoterm.reviews.recover();
      await waitFor(async () => (await roundOf(unanswered.review.number, 1)).delivery === "done" && (await roundOf(answered.review.number, 1)).delivery === "done", 15_000);
      await idle(restarted);
    } finally {
      await restarted.close();
    }
    const calls = reviewerCalls().slice(before);
    assert.equal(calls.length, 1, "só a correção sem resposta chama o revisor");
    assert.equal(argOf(calls[0]!, "--resume"), unanswered.review.sessionId, "na mesma sessão");
    assert.match(calls[0]!.prompt, /^O bloco hw-veredito da rodada 1 não está certo:\n- "aprovado" com 1 achado que bloqueia/);
    const fixed = await roundOf(unanswered.review.number, 1);
    assert.deepEqual([fixed.status, fixed.verdictStatus, fixed.correctionAsked], ["done", "mudancas", true]);
    const failed = await roundOf(answered.review.number, 1);
    assert.equal(failed.status, "failed");
    assert.match(failed.error ?? "", /^o revisor não entregou um veredito válido: "aprovado" com 1 achado que bloqueia/);
  });
});
