import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { argOf, closedEarly, FAKE_STATE, fakeCalls, makeAgent, makeFolder, setScript, startNeoterm, type TestNeoterm, waitFor } from "./harness.ts";
import { answer, call, EXPECTATION, git, projectRepo, skillsRepo, verdict } from "./review-helpers.ts";

const { readSettings, writeSettings } = await import("../src/config.ts");
const { attention, expectations, reviewRounds, reviews } = await import("../src/db/schema.ts");
const { raiseAttention, resolveAttentionOf } = await import("../src/attention.ts");
const { neotermTools } = await import("../src/mcp/tools.ts");
const { ensureAgentRow, mainConversation } = await import("../src/store/conversations.ts");
const { queueText, REVIEWS_AT_ONCE } = await import("../src/review/reviews.ts");
const { and, eq, isNull } = await import("drizzle-orm");

/*
 * Pedir revisão: o revisor roda numa sessão própria (o Claude falso faz o papel dele, pelo roteiro
 * "revisor"), o veredito é conferido e entregue a quem pediu, que é acordado.
 */

let t: TestNeoterm;
let offsetMs = 0;
let settings: Awaited<ReturnType<typeof readSettings>>;
before(async () => {
  t = await startNeoterm({ now: () => new Date(Date.now() + offsetMs) });
  settings = await readSettings();
  await writeSettings({ ...settings, skills: skillsRepo() });
  for (const slug of ["ana", "bia", "caio", "duda", "eli", "fabi"]) await makeAgent(slug, {});
});
after(async () => {
  await writeSettings(settings);
  await t.close();
});

type Message = { author: string; text: string; meta: { delivery?: { from: string; title: string } } };
const messagesOf = async (slug: string) => (await t.api<{ messages: Message[] }>(`/agents/${slug}/messages?limit=200`)).body.messages;
const reviewerCalls = () => fakeCalls().filter((entry) => entry.agent === "revisor");
/**
 * A linha do prompt do revisor sobre esperar a verificação longa no mesmo turno (revisão 188, em
 * 09/12/2026), com o teto do turno (2 h) e o limite parado (20 min) de hoje.
 */
const WAIT_LINE =
  'Seu turno acaba quando você responde, e não há outro para mandar o resultado depois: nunca responda "mando quando terminar". O que fica em segundo plano termina com a sessão, e no fim da rodada o neoterm encerra o que você deixou rodando. Verificação mais longa que uma chamada (10 min): rode em segundo plano, com a saída num arquivo, e espere neste turno, em chamadas de até 10 min (timeout 600000), até ter o resultado; só então responda. Container, rode sem -d: com -d, ele escapa do encerramento e fica rodando sem dono. O turno tem teto de 2 h e é encerrado depois de 20 min parado; se a verificação não couber, marque o item como nao_verificavel e diga por quê.';
const roundOf = async (review: number, round: number) =>
  (await t.db.select().from(reviewRounds).where(and(eq(reviewRounds.reviewNumber, review), eq(reviewRounds.round, round))))[0];

/** O agente registra a expectativa e devolve o número. */
async function register(agent: string, folder: string, title: string): Promise<number> {
  setScript({ [agent]: call("register_expectation", { title, folder, text: EXPECTATION }) });
  const outcome = await t.neoterm.chat(agent, "registra");
  return Number(/Expectativa (\d+) registrada/.exec(outcome.text)![1]);
}

/** O agente pede a revisão (com o roteiro do revisor, se dado); devolve a resposta da ferramenta. */
async function requestReview(agent: string, args: Record<string, unknown>, afterwards: string[] = [], reviewer?: string | string[]): Promise<string> {
  setScript({ [agent]: [call("request_review", args), ...afterwards], ...(reviewer ? { revisor: reviewer } : {}) });
  const outcome = await t.neoterm.chat(agent, "pede a revisão");
  return outcome.text.replace("[request_review] ", "");
}

describe("pedir revisão", () => {
  let project: ReturnType<typeof projectRepo>;
  let expectation: number;
  let first: string;
  let session: string | undefined;

  before(async () => {
    project = projectRepo("projeto-revisao");
    expectation = await register("ana", project.folder, "x vale 2");
  });

  it("rodada 1: o revisor roda numa sessão própria, na pasta, com as skills, esforço médio e sem as ferramentas do neoterm; o veredito chega e acorda quem pediu", async () => {
    first = project.commit("x = 2");
    setScript({ ana: [call("request_review", { expectation, commit: first.slice(0, 10), base: "main~1", request: "a pessoa pediu x = 2", tested: "rodei o app" }), "vou corrigir"], revisor: answer(verdict(first, 1)) });
    // Um esforço padrão dos agentes, que não vale para o revisor. Fica até o revisor começar: ele lê a
    // config no começo da rodada.
    const configured = await readSettings();
    const reviewersBefore = reviewerCalls().length;
    await writeSettings({ ...configured, defaultEffort: "max" });
    const outcome = await t.neoterm.chat("ana", "pede a revisão").finally(async () => {
      await waitFor(() => reviewerCalls().length > reviewersBefore).catch(() => {});
      await writeSettings(configured);
    });
    assert.match(
      outcome.text,
      new RegExp(`^\\[request_review\\] Revisão 1, rodada 1 pedida \\(expectativa ${expectation}, versão 1, commit ${first.slice(0, 7)}\\)\\. O revisor trabalha numa sessão própria; o veredito chega nesta conversa e você vai ser acordado para continuar\\. Não peça de novo\\.$`),
    );
    await waitFor(async () => (await messagesOf("ana")).at(-1)?.text === "vou corrigir");

    const reviewer = reviewerCalls()[0]!;
    assert.equal(reviewer.cwd, project.folder);
    assert.ok(argOf(reviewer, "--plugin-dir"), "com as skills do time");
    assert.equal(argOf(reviewer, "--effort"), "medium", "o esforço do revisor, não o padrão dos agentes");
    const asked = fakeCalls().find((entry) => entry.agent === "ana" && entry.prompt.includes("pede a revisão"))!;
    assert.equal(argOf(asked, "--effort"), "max", "o agente, com o padrão da config");
    assert.equal(argOf(reviewer, "--mcp-config"), undefined, "sem as ferramentas do neoterm");
    // Nem os conectores da conta (o Linear é dos agentes): só o que o revisor já usa.
    assert.ok(reviewer.args.includes("--strict-mcp-config"), "sem conectores");
    assert.equal(argOf(reviewer, "--settings"), undefined, "nem o hook da compactação");
    assert.equal(argOf(reviewer, "--disallowedTools"), undefined);
    session = argOf(reviewer, "--session-id");
    assert.ok(session);
    assert.match(reviewer.system, /^Você é revisor, o revisor de código do neoterm\./);
    // Duas revisões rodam ao mesmo tempo: a limpeza de uma não pode levar a worktree da outra.
    assert.ok(
      reviewer.system.includes(
        "Experimentos numa worktree temporária, removida no fim. Remova só o que você criou (git worktree remove na sua worktree): nunca a pasta de cima, como /tmp/hw-revisao, nem o que for de outra revisão, que pode estar rodando ao mesmo tempo.",
      ),
      reviewer.system,
    );
    // O turno acaba na resposta: o que ficar em segundo plano morre com a sessão (revisão 188).
    assert.ok(reviewer.system.includes(WAIT_LINE), reviewer.system);
    for (const piece of [
      `Pedido de revisão, rodada 1 (revisão 1 da expectativa ${expectation}: x vale 2).`,
      `- Commit: ${first}. Base: ${project.base}. O diff: git diff ${project.base}...${first}.`,
      "a pessoa pediu x = 2",
      "- E1. app.ts exporta x = 2.",
      "Como o autor testou:\nrodei o app",
      '"rodada": 1',
      "confirme o commit com git rev-parse HEAD",
    ]) {
      assert.ok(reviewer.prompt.includes(piece), `o prompt tem: ${piece}\n---\n${reviewer.prompt}`);
    }

    const round = await roundOf(1, 1);
    assert.deepEqual([round?.status, round?.verdictStatus, round?.blockers, round?.delivery, round?.expectationVersion], ["done", "mudancas", 1, "done", 1]);
    const note = (await messagesOf("ana")).find((message) => message.meta.delivery?.from === "revisor")!;
    assert.equal(note.meta.delivery?.title, `Revisão da expectativa ${expectation}, rodada 1: mudanças (1 bloqueia)`);
    assert.equal(note.text, `x vale 2 · commit ${first.slice(0, 7)}.\nBloqueiam:\n- A1 · app.ts:1 · o x continua 1`);
    const wake = fakeCalls().filter((entry) => entry.agent === "ana").at(-1)!;
    assert.match(wake.prompt, /^\[Veredito da revisão 1, rodada 1: mudanças \(1 bloqueia\)\]\n\nA resposta do revisor:\n\nRevisei o commit\./);
    assert.match(wake.prompt, /Corrija o que bloqueia e peça a rodada 2 com request_review \(expectativa \d+\): o neoterm passa este veredito ao revisor\./);
  });

  it("rodada 2: na mesma sessão do revisor, com o veredito da rodada 1; aprovado", async () => {
    const second = project.commit("x = 2 de verdade");
    const approved = verdict(second, 2, {
      status: "aprovado",
      expectativa: [
        { id: "E1", resultado: "atendido", evidencia: "x = 2" },
        { id: "E2", resultado: "pendente" },
      ],
      achados: [],
      anteriores: [{ id: "A1", local: "app.ts:1", achado: "o x continua 1", resolvido: true }],
    });
    const response = await requestReview("ana", { expectation, commit: second, base: project.base, request: "a pessoa pediu x = 2", tested: "rodei de novo" }, ["vou fazer o push"], answer(approved));
    assert.match(response, /^Revisão 1, rodada 2 pedida/);
    await waitFor(async () => (await messagesOf("ana")).at(-1)?.text === "vou fazer o push");
    const reviewer = reviewerCalls().at(-1)!;
    assert.equal(argOf(reviewer, "--resume"), session, "a mesma sessão");
    assert.ok(reviewer.system.includes(WAIT_LINE), "a rodada seguinte também sabe que o turno acaba na resposta");
    assert.ok(reviewer.prompt.includes("O veredito da rodada 1, para conferir primeiro"));
    assert.ok(reviewer.prompt.includes('"achado": "o x continua 1"'));
    assert.ok(reviewer.prompt.includes('"rodada": 2'));
    const note = (await messagesOf("ana")).filter((message) => message.meta.delivery?.from === "revisor").at(-1)!;
    assert.equal(note.meta.delivery?.title, `Revisão da expectativa ${expectation}, rodada 2: aprovado`);
    const wake = fakeCalls().filter((entry) => entry.agent === "ana").at(-1)!;
    assert.match(wake.prompt, new RegExp(`Siga com o push e o deploy do commit aprovado ${second}`));
    assert.equal((await roundOf(1, 2))?.verdictStatus, "aprovado");
  });

  it("depois de uma rodada que falhou, a seguinte leva o último veredito que existe e diz que a anterior falhou", async () => {
    // A rodada 2 (aprovada) é a última com veredito; a rodada 3 falha; a 4 leva o veredito da 2.
    const third = project.commit("rodada 3");
    const fourth = project.commit("rodada 4");
    const incoherent = answer(verdict(third, 3, { status: "aprovado" }));
    setScript({
      ana: [call("request_review", { expectation, commit: third, base: project.base, request: "x", tested: "y" }), "ana viu a falha"],
      revisor: [incoherent, incoherent],
    });
    await t.neoterm.chat("ana", "pede a 3");
    await waitFor(async () => (await messagesOf("ana")).at(-1)?.text === "ana viu a falha", 15_000);
    assert.equal((await roundOf(1, 3))?.status, "failed");
    await requestReview("ana", { expectation, commit: fourth, base: project.base, request: "x", tested: "y" }, ["ana leu a 4"], answer(verdict(fourth, 4)));
    await waitFor(async () => (await messagesOf("ana")).at(-1)?.text === "ana leu a 4", 15_000);
    const prompt = reviewerCalls().filter((entry) => entry.prompt.startsWith("Pedido de revisão, rodada 4")).at(-1)!.prompt;
    assert.match(prompt, /A rodada 3 terminou sem veredito \(o revisor não entregou um veredito válido: [^)]*\)\.\nO veredito da rodada 2, para conferir primeiro/);
  });

  it("recusa: expectativa que não existe, de outro agente, commit que não existe, rodada em andamento, sem as skills", async () => {
    const args = { expectation, commit: "HEAD", base: project.base, request: "x", tested: "y" };
    assert.equal(await requestReview("ana", { ...args, expectation: 99 }), "Não deu: não existe expectativa 99.");
    assert.equal(await requestReview("bia", args), `Não deu: a expectativa ${expectation} é de ana; quem pede a revisão é quem a registrou.`);
    assert.equal(await requestReview("ana", { ...args, commit: "naoexiste" }), `Não deu: o commit naoexiste não existe no repositório de ${project.folder}.`);
    assert.equal(await requestReview("ana", { ...args, base: "basequenaoexiste" }), `Não deu: a base basequenaoexiste não existe no repositório de ${project.folder}.`);
    assert.equal(await requestReview("ana", { ...args, folder: "/outra/pasta" }), `Não deu: a expectativa ${expectation} é da pasta ${project.folder}; a revisão roda nela.`);
    const current = await t.neoterm.core.db.select().from(reviewRounds);
    // Rodada em andamento: o revisor demora. Os dois pedidos no mesmo roteiro, para o do revisor não mudar no meio.
    const head = git(project.folder, "rev-parse", "HEAD");
    setScript({ ana: [call("request_review", args), call("request_review", args), "ok"], revisor: `!dormir 1500\n${answer(verdict(head, 5))}` });
    assert.match((await t.neoterm.chat("ana", "pede")).text, /^\[request_review\] Revisão 1, rodada 5 pedida/);
    assert.equal(
      (await t.neoterm.chat("ana", "pede de novo")).text.replace("[request_review] ", ""),
      "Não deu: a rodada 5 da revisão 1 ainda não terminou; o veredito chega nesta conversa.",
    );
    // O veredito da rodada 5 acorda a ana; espera esse turno acabar antes do próximo roteiro.
    await waitFor(async () => (await roundOf(1, 5))?.delivery === "done", 15_000);
    await waitFor(async () => (await messagesOf("ana")).at(-1)?.text === "ok");
    // Sem as skills do time não há hw:revisao.
    const configured = await readSettings();
    await writeSettings({ ...configured, skills: undefined });
    try {
      assert.equal(await requestReview("ana", args), "Não deu: as skills do time não estão configuradas, e sem a hw:revisao não há revisão; peça à pessoa para configurar.");
    } finally {
      await writeSettings(configured);
    }
    assert.equal((await t.neoterm.core.db.select().from(reviewRounds)).length, current.length + 1, "só a rodada 5 foi gravada");
  });
});

describe("a sessão do revisor dura o que a revisão durar", () => {
  it("a entrada do revisor só fecha quando ele termina: uma revisão longa não é cortada", async () => {
    const project = projectRepo("projeto-longa");
    const number = await register("duda", project.folder, "longa");
    const commit = project.commit("muda");
    await requestReview("duda", { expectation: number, commit, base: project.base, request: "x", tested: "y" }, ["duda leu"], `!dormir 1500\n${answer(verdict(commit, 1))}`);
    await waitFor(async () => (await messagesOf("duda")).at(-1)?.text === "duda leu", 15_000);
    // No Claude Code de verdade, a entrada fechada com ele trabalhando o mataria 15 s depois.
    assert.deepEqual(closedEarly().filter((entry) => entry.agent === "revisor"), []);
  });
});

describe("o veredito conferido", () => {
  it("sem o bloco, o neoterm pede a correção uma vez, na mesma sessão; corrigido, vale", async () => {
    const project = projectRepo("projeto-correcao");
    const number = await register("bia", project.folder, "correção");
    const commit = project.commit("muda");
    const before = reviewerCalls().length;
    await requestReview("bia", { expectation: number, commit, base: project.base, request: "x", tested: "y" }, ["ok"], ["Revisei, mas esqueci o bloco.", answer(verdict(commit, 1))]);
    await waitFor(async () => (await messagesOf("bia")).at(-1)?.text === "ok");
    const calls = reviewerCalls().slice(before);
    assert.equal(calls.length, 2);
    assert.equal(argOf(calls[1]!, "--resume"), argOf(calls[0]!, "--session-id"));
    assert.match(calls[1]!.prompt, /^O bloco hw-veredito da rodada 1 não está certo:\n- a resposta não termina com o bloco "```json hw-veredito"/);
    // O turno da correção é outro processo: o que o anterior deixou em segundo plano já morreu.
    assert.ok(calls[1]!.system.includes(WAIT_LINE), "a correção também sabe que o turno acaba na resposta");
    const [review] = await t.db.select().from(reviews).where(eq(reviews.expectationNumber, number));
    assert.equal((await roundOf(review!.number, 1))?.status, "done");
  });

  it("aprovado com achado que bloqueia, duas vezes: a rodada falha, e a falha é entregue", async () => {
    const project = projectRepo("projeto-incoerente");
    const number = await register("caio", project.folder, "incoerente");
    const commit = project.commit("muda");
    const incoherent = answer(verdict(commit, 1, { status: "aprovado" }));
    await requestReview("caio", { expectation: number, commit, base: project.base, request: "x", tested: "y" }, ["entendi"], [incoherent, incoherent]);
    await waitFor(async () => (await messagesOf("caio")).at(-1)?.text === "entendi");
    const [review] = await t.db.select().from(reviews).where(eq(reviews.expectationNumber, number));
    const round = await roundOf(review!.number, 1);
    assert.equal(round?.status, "failed");
    assert.match(round?.error ?? "", /^o revisor não entregou um veredito válido: "aprovado" com 1 achado que bloqueia; "aprovado" com E1 não atendido$/);
    const note = (await messagesOf("caio")).find((message) => message.meta.delivery?.from === "revisor")!;
    assert.equal(note.meta.delivery?.title, `Revisão da expectativa ${number}, rodada 1: falhou`);
  });
});

describe("as revisões em paralelo, com teto", () => {
  it(`no máximo ${REVIEWS_AT_ONCE} ao mesmo tempo; a terceira espera e começa quando uma termina`, async () => {
    const pedidos: { agent: string; number: number; commit: string; base: string }[] = [];
    for (const agent of ["ana", "bia", "duda", "eli"]) {
      const project = projectRepo(`projeto-teto-${agent}`);
      const number = await register(agent, project.folder, `teto ${agent}`);
      pedidos.push({ agent, number, commit: project.commit("muda"), base: project.base });
    }
    // O Claude falso lê o roteiro do revisor em ordem: as rodadas começam na ordem dos pedidos.
    const verdicts = pedidos.map((pedido) => `!dormir 1200\n${answer(verdict(pedido.commit, 1))}`);
    setScript({ revisor: verdicts, ...Object.fromEntries(pedidos.map((pedido) => [pedido.agent, [call("request_review", { expectation: pedido.number, commit: pedido.commit, base: pedido.base, request: "x", tested: "y" }), "ok"]])) });
    const before = reviewerCalls().length;
    const responses: string[] = [];
    for (const pedido of pedidos) responses.push((await t.neoterm.chat(pedido.agent, "pede a revisão")).text.replace("[request_review] ", ""));
    // O terceiro: as duas que rodam estão na frente, e basta uma terminar. O quarto: três na frente, duas terminando.
    assert.match(responses[0]!, /Não peça de novo\.$/);
    assert.match(responses[1]!, /Não peça de novo\.$/);
    assert.match(responses[2]!, /Há 2 revisões na frente; a sua começa quando uma delas terminar\.$/);
    assert.match(responses[3]!, /Há 3 revisões na frente; a sua começa quando 2 delas terminarem\.$/);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(reviewerCalls().length - before, REVIEWS_AT_ONCE, "só duas rodando");
    await waitFor(async () => reviewerCalls().length - before === 4, 20_000);
    // Tudo assentado antes do próximo teste: as três rodadas terminadas e entregues, e os autores acordados.
    for (const pedido of pedidos) {
      const [review] = await t.db.select().from(reviews).where(eq(reviews.expectationNumber, pedido.number));
      await waitFor(async () => (await roundOf(review!.number, 1))?.delivery === "done", 20_000);
      await waitFor(async () => (await messagesOf(pedido.agent)).at(-1)?.text === "ok", 20_000);
    }
  });
});

describe("a vaga da revisão", () => {
  it("fica livre quando o veredito sai, sem esperar o turno em que o autor é acordado", async () => {
    const project = projectRepo("projeto-vaga");
    const slow = await register("fabi", project.folder, "autor demorado");
    const commit = project.commit("muda");
    // bia e caio no mesmo projeto e commit: o veredito de uma serve à outra, seja qual for a ordem.
    const shared = projectRepo("projeto-vaga-dupla");
    const others = [] as { agent: string; number: number }[];
    for (const agent of ["bia", "caio"]) others.push({ agent, number: await register(agent, shared.folder, `vaga ${agent}`) });
    const sharedCommit = shared.commit("muda");
    const slowAnswer = `!dormir 2500\n${answer(verdict(sharedCommit, 1))}`;
    setScript({
      // fabi, acordada pelo veredito, demora no turno dela; as revisões de bia e caio também demoram.
      fabi: [call("request_review", { expectation: slow, commit, base: project.base, request: "x", tested: "y" }), "!dormir 4000\nfabi corrigiu"],
      revisor: [answer(verdict(commit, 1)), slowAnswer, slowAnswer],
      ...Object.fromEntries(others.map((other) => [other.agent, [call("request_review", { expectation: other.number, commit: sharedCommit, base: shared.base, request: "x", tested: "y" }), "ok"]])),
    });
    await t.neoterm.chat("fabi", "pede");
    const [review] = await t.db.select().from(reviews).where(eq(reviews.expectationNumber, slow));
    await waitFor(async () => (await roundOf(review!.number, 1))?.delivery === "done", 10_000);
    await waitFor(() => t.neoterm.core.engine.running.includes("fabi"));
    // Com a fabi ainda no turno dela, as duas vagas estão livres: as duas revisões começam juntas.
    const before = reviewerCalls().length;
    for (const other of others) {
      const response = (await t.neoterm.chat(other.agent, "pede")).text;
      assert.doesNotMatch(response, /na frente/, response);
    }
    await waitFor(() => reviewerCalls().length - before === 2, 1500);
    assert.ok(t.neoterm.core.engine.running.includes("fabi"), "as duas começaram com a fabi ainda no turno dela");
    await waitFor(async () => (await messagesOf("fabi")).at(-1)?.text === "fabi corrigiu", 15_000);
    for (const other of others) await waitFor(async () => (await messagesOf(other.agent)).at(-1)?.text === "ok", 15_000);
  });
});

describe("a terceira rodada seguida sem aprovação vai para a pessoa", () => {
  let project: ReturnType<typeof projectRepo>;
  let expectation: number;
  let review: number;
  let remote: string;
  const openFor = (number: number) =>
    t.db.select().from(attention).where(and(eq(attention.kind, "review_decision"), eq(attention.reviewNumber, number), isNull(attention.resolvedAt)));
  /** Uma rodada do gil: um commit novo, o pedido, o revisor com o roteiro dado, e o gil lendo o veredito. */
  async function round(n: number, reviewer: (commit: string) => string | string[]): Promise<{ response: string; commit: string }> {
    const commit = project.commit(`rodada ${n}`);
    const response = await requestReview("gil", { expectation, commit, base: project.base, request: "x", tested: "y" }, [`gil leu a ${n}`], reviewer(commit));
    await waitFor(async () => (await messagesOf("gil")).at(-1)?.text === `gil leu a ${n}`, 15_000);
    review ??= (await t.db.select().from(reviews).where(eq(reviews.expectationNumber, expectation)))[0]!.number;
    return { response, commit };
  }
  const changes = (n: number) => (commit: string) => answer(verdict(commit, n));
  const approves = (n: number) => (commit: string) =>
    answer(verdict(commit, n, { status: "aprovado", expectativa: [{ id: "E1", resultado: "atendido", evidencia: "ok" }, { id: "E2", resultado: "pendente" }], achados: [] }));
  const wakeOf = () => fakeCalls().filter((entry) => entry.agent === "gil").at(-1)!.prompt;

  before(async () => {
    await makeAgent("gil", {});
    project = projectRepo("projeto-rodadas");
    remote = makeFolder("remoto-rodadas.git");
    git(remote, "init", "-q", "--bare");
    expectation = await register("gil", project.folder, "rodadas presas");
  });

  it("rodadas 1 (mudanças) e 2 (falha) não abrem nada; na 3, o item abre e o veredito manda esperar a pessoa", async () => {
    // Na rodada 1, o revisor tenta subir: ele roda sem as ferramentas do neoterm, e a trava não deixa.
    await round(1, (commit) => `!sh git push ${remote} HEAD:refs/heads/revisor 2>&1\n${answer(verdict(commit, 1))}`);
    assert.match((await roundOf(review, 1))?.output ?? "", /^\[sh 1\] .*não deu para conferir \(este processo não sabe onde está o motor\)/s);
    assert.throws(() => git(remote, "rev-parse", "--verify", "--quiet", "refs/heads/revisor"), "o revisor não subiu nada");
    assert.equal((await openFor(review)).length, 0);
    assert.match(wakeOf(), /Corrija o que bloqueia e peça a rodada 2 com request_review/);

    await round(2, (commit) => {
      const incoherent = answer(verdict(commit, 2, { status: "aprovado" }));
      return [incoherent, incoherent];
    });
    assert.equal((await roundOf(review, 2))?.status, "failed");
    assert.equal((await openFor(review)).length, 0);

    await round(3, changes(3));
    const [item, ...more] = await openFor(review);
    assert.equal(more.length, 0);
    assert.equal(item?.agentId, (await ensureAgentRow(t.db, "gil")).id);
    assert.equal(
      item?.text,
      `Revisão ${review} de gil (expectativa ${expectation}: rodadas presas): 3 rodadas seguidas sem aprovação (1 sem veredito); a 3 terminou com mudanças (1 bloqueia). A decisão é sua: o último veredito está na conversa de gil.`,
    );
    const wake = wakeOf();
    assert.match(wake, /Esta é a 3ª rodada seguida sem aprovação: a decisão vai para a pessoa, que já foi avisada em "precisa de você"\. Não peça outra rodada antes de ela decidir/);
    assert.ok(!wake.includes("peça a rodada 4"), wake);
    const note = (await messagesOf("gil")).filter((message) => message.meta.delivery?.from === "revisor").at(-1)!;
    assert.ok(note.text.endsWith("\n3 rodadas seguidas sem aprovação: a decisão é da pessoa."), note.text);
  });

  it("a rodada seguinte ainda pode ser pedida, com o lembrete; ela atualiza o item; dispensado, ele abre de novo; a aprovada o fecha", async () => {
    const [opened] = await openFor(review);
    const fourth = await round(4, changes(4));
    assert.ok(fourth.response.endsWith(" Esta revisão já teve 3 rodadas seguidas sem aprovação: esta só vale se a pessoa decidiu seguir."), fourth.response);
    const [updated, ...more] = await openFor(review);
    assert.equal(more.length, 0);
    assert.equal(updated?.id, opened?.id, "o mesmo item");
    assert.match(updated?.text ?? "", /: 4 rodadas seguidas sem aprovação \(1 sem veredito\); a 4 terminou/);

    assert.equal((await t.api(`/attention/${updated!.id}/resolve`, { body: {} })).status, 200);
    await round(5, changes(5));
    const [reopened] = await openFor(review);
    assert.ok(reopened && reopened.id !== updated!.id, "dispensado, abre um novo");
    assert.match(reopened.text, /: 5 rodadas seguidas sem aprovação/);

    const sixth = await round(6, approves(6));
    assert.equal((await openFor(review)).length, 0, "a aprovada fecha o item");
    assert.match(wakeOf(), new RegExp(`Siga com o push e o deploy do commit aprovado ${sixth.commit}.*Suba exatamente este commit \\(merge --ff-only; sem rebase, amend ou squash\\): o git dos agentes só sobe commit aprovado\\.`, "s"));
  });

  it("depois de uma aprovada, a contagem recomeça: o item só abre na terceira seguida", async () => {
    await round(7, changes(7));
    const eighth = await round(8, changes(8));
    assert.ok(!eighth.response.includes("rodadas seguidas sem aprovação"), eighth.response);
    assert.equal((await openFor(review)).length, 0);
    await round(9, changes(9));
    const [item] = await openFor(review);
    assert.match(item?.text ?? "", /: 3 rodadas seguidas sem aprovação; a 9 terminou com mudanças \(1 bloqueia\)/);
  });

  it("get_expectation mostra as rodadas e o commit aprovado", async () => {
    const approved = (await roundOf(review, 6))!.commit;
    setScript({ gil: call("get_expectation", { expectation }) });
    const text = (await t.neoterm.chat("gil", "lê a expectativa")).text;
    const short = async (n: number) => (await roundOf(review, n))!.commit.slice(0, 7);
    for (const line of [
      `Revisão ${review}:`,
      `- rodada 1, commit ${await short(1)}: mudanças (1 bloqueia)`,
      `- rodada 2, commit ${await short(2)}: falhou`,
      `- rodada 6, commit ${await short(6)}: aprovado`,
      `- rodada 9, commit ${await short(9)}: mudanças (1 bloqueia)`,
      `Commit aprovado: ${approved} (rodada 6).`,
    ]) {
      assert.ok(text.includes(line), `${line}\n---\n${text}`);
    }
  });

  it("duas revisões presas, dois itens; a mesma de novo atualiza o dela", async () => {
    const { bus } = t.neoterm.core;
    // A revisão 1, do primeiro bloco (aprovada na rodada 2; sem aprovação nas 3, 4 e 5), abriu o dela na 5.
    const [first, ...more] = await openFor(1);
    assert.equal(more.length, 0);
    assert.match(first?.text ?? "", /^Revisão 1 de ana \(expectativa \d+: x vale 2\): 3 rodadas seguidas sem aprovação \(1 sem veredito\); a 5 terminou com mudanças/);
    // Outra revisão do gil, presa também: um item para cada uma, mesmo sendo do mesmo agente.
    const gil = (await ensureAgentRow(t.db, "gil")).id;
    const [otherExpectation] = await t.db.insert(expectations).values({ title: "outra", folder: project.folder, agentId: gil, agentSlug: "gil" }).returning();
    const [other] = await t.db
      .insert(reviews)
      .values({ expectationNumber: otherExpectation!.number, agentId: gil, agentSlug: "gil", folder: project.folder, sessionId: crypto.randomUUID() })
      .returning();
    const [mine] = await openFor(review);
    await raiseAttention(t.db, bus, { kind: "review_decision", agentId: gil, reviewNumber: other!.number, text: "a outra do gil" });
    await raiseAttention(t.db, bus, { kind: "review_decision", agentId: gil, reviewNumber: review, text: "esta de novo" });
    assert.deepEqual((await openFor(review)).map((item) => [item.id, item.text]), [[mine!.id, "esta de novo"]]);
    assert.deepEqual((await openFor(other!.number)).map((item) => item.text), ["a outra do gil"]);
    for (const number of [1, other!.number, review]) await resolveAttentionOf(t.db, bus, { kind: "review_decision", reviewNumber: number });
    assert.equal((await openFor(1)).length + (await openFor(other!.number)).length + (await openFor(review)).length, 0);
  });
});

describe("nada se perde", () => {
  it("restart: a rodada que rodava continua na mesma sessão; a que começou 3 vezes falha; o veredito devido é entregue", async () => {
    const duda = await ensureAgentRow(t.db, "duda");
    const conversation = (await mainConversation(t.db, duda.id)).id;
    const make = async (title: string, round: Partial<typeof reviewRounds.$inferInsert>, sessionStarted: boolean) => {
      const project = projectRepo(`projeto-${title}`);
      const number = await register("duda", project.folder, title);
      const commit = project.commit("muda");
      const sessionId = crypto.randomUUID();
      if (sessionStarted) {
        mkdirSync(join(FAKE_STATE, "sessions"), { recursive: true });
        writeFileSync(join(FAKE_STATE, "sessions", `${sessionId}.json`), JSON.stringify(["o pedido da rodada 1"]));
      }
      const [review] = await t.db
        .insert(reviews)
        .values({ expectationNumber: number, agentId: duda.id, agentSlug: "duda", folder: project.folder, sessionId, sessionStarted })
        .returning();
      await t.db.insert(reviewRounds).values({
        reviewNumber: review!.number,
        round: 1,
        expectationVersion: 1,
        commit,
        base: project.base,
        request: "x",
        tested: "y",
        conversationId: conversation,
        ...round,
      });
      return { review: review!, commit };
    };
    // O que o motor anterior deixou no banco quando parou.
    const interrupted = await make("interrompida", { status: "running", attempts: 1, promptSent: true }, true);
    const tired = await make("cansada", { status: "running", attempts: 3, promptSent: true }, true);
    const owed = await make("devida", { status: "done", delivery: "owed", output: "Revisei.", verdictStatus: "mudancas", blockers: 1 }, true);
    await t.db.update(reviewRounds).set({ verdict: verdict(owed.commit, 1) as never }).where(eq(reviewRounds.reviewNumber, owed.review.number));
    setScript({ revisor: answer(verdict(interrupted.commit, 1)), duda: "duda leu" });

    // Um motor novo sobre o mesmo banco, como depois de um restart.
    const before = reviewerCalls().length;
    const restarted = await startNeoterm();
    try {
      await restarted.neoterm.reviews.recover();
      await waitFor(async () => (await roundOf(interrupted.review.number, 1))?.delivery === "done", 15_000);
      await waitFor(async () => (await roundOf(tired.review.number, 1))?.delivery === "done");
      await waitFor(async () => (await roundOf(owed.review.number, 1))?.delivery === "done");
      await waitFor(async () => (await messagesOf("duda")).filter((message) => message.text === "duda leu").length === 3, 15_000);
      await waitFor(() => restarted.neoterm.core.engine.running.length === 0);
    } finally {
      await restarted.close();
    }
    const resumed = reviewerCalls().slice(before);
    assert.equal(resumed.length, 1, "só a interrompida roda de novo");
    assert.equal(argOf(resumed[0]!, "--resume"), interrupted.review.sessionId, "na mesma sessão");
    assert.match(resumed[0]!.prompt, /^A rodada 1 desta revisão foi interrompida/);
    assert.equal((await roundOf(interrupted.review.number, 1))?.status, "done");
    const failed = await roundOf(tired.review.number, 1);
    assert.deepEqual([failed?.status, failed?.error], ["failed", "o neoterm reiniciou no meio desta rodada vezes demais"]);
    const titles = (await messagesOf("duda")).filter((message) => message.meta.delivery?.from === "revisor").map((message) => message.meta.delivery!.title);
    for (const number of [interrupted.review.expectationNumber, tired.review.expectationNumber, owed.review.expectationNumber]) {
      assert.ok(titles.some((title) => title.startsWith(`Revisão da expectativa ${number}, rodada 1:`)), `entregue: ${number}`);
    }
  });

  it("num grupo, o veredito entra no grupo e acorda quem pediu ali", async () => {
    const project = projectRepo("projeto-grupo-revisao");
    const number = await register("caio", project.folder, "no grupo");
    const commit = project.commit("muda");
    await t.api("/groups", { body: { slug: "revisoes", folder: project.folder, members: ["caio", "duda"] } });
    setScript({
      caio: [call("request_review", { expectation: number, commit, base: project.base, request: "x", tested: "y" }), "caio leu no grupo"],
      revisor: answer(verdict(commit, 1)),
    });
    await t.api("/groups/revisoes/messages", { body: { text: "@caio pede a revisão" } });
    const group = async () => (await t.api<{ messages: Message[] }>("/groups/revisoes/messages")).body.messages;
    await waitFor(async () => (await group()).at(-1)?.text === "caio leu no grupo", 15_000);
    const note = (await group()).find((message) => message.meta.delivery?.from === "revisor");
    assert.equal(note?.meta.delivery?.title, `Revisão da expectativa ${number}, rodada 1: mudanças (1 bloqueia)`);
    const wake = fakeCalls().filter((entry) => entry.agent === "caio").at(-1)!;
    assert.match(wake.prompt, /\[Veredito da revisão \d+, rodada 1: mudanças \(1 bloqueia\)\]\n\nA resposta do revisor:\n\nRevisei o commit\./);
    assert.ok(wake.prompt.includes('"achado": "o x continua 1"'), "o veredito inteiro");
    assert.match(wake.prompt, /Corrija o que bloqueia e peça a rodada 2 com request_review/);
    assert.match(wake.prompt, /Responda no grupo\.$/);
  });
  // Este teste deixa as revisões do motor de teste pausadas até a renovação (2 h à frente no relógio
  // real): nenhuma rodada pedida depois dele começa. Os testes que rodam revisões vêm antes.
  it("limite do plano: a rodada espera a renovação, nenhuma outra começa antes, e ela continua na mesma sessão", async () => {
    const resetAt = new Date(Math.floor((Date.now() + 120 * 60_000) / 60_000) * 60_000);
    const clock = new Intl.DateTimeFormat("en-US", { timeZone: "America/Sao_Paulo", hour: "numeric", minute: "2-digit", hour12: true })
      .format(resetAt)
      .replace(/[\s\u202f]?([AP]M)/i, (_, half: string) => half.toLowerCase());
    const limit = `You've hit your 5-hour limit · resets ${clock} (America/Sao_Paulo)`;
    // As duas revisões no mesmo projeto e commit: o veredito de uma serve à outra, seja qual for a ordem.
    const shared = projectRepo("projeto-limite");
    const one = await register("ana", shared.folder, "limite um");
    const two = await register("bia", shared.folder, "limite dois");
    const commit = shared.commit("muda");
    setScript({
      revisor: [`!erro ${limit}`, answer(verdict(commit, 1)), answer(verdict(commit, 1))],
      ana: [call("request_review", { expectation: one, commit, base: shared.base, request: "x", tested: "y" }), "ana leu"],
      bia: [call("request_review", { expectation: two, commit, base: shared.base, request: "x", tested: "y" }), "bia leu"],
    });
    const before = reviewerCalls().length;
    await t.neoterm.chat("ana", "pede");
    const [reviewOne] = await t.db.select().from(reviews).where(eq(reviews.expectationNumber, one));
    await waitFor(async () => (await roundOf(reviewOne!.number, 1))?.notBefore !== null && (await roundOf(reviewOne!.number, 1))?.status === "queued");
    const deferred = await roundOf(reviewOne!.number, 1);
    assert.equal(deferred?.notBefore?.toISOString(), new Date(resetAt.getTime() + 60_000).toISOString());
    assert.equal(deferred?.attempts, 0, "o limite não conta como tentativa");
    // Com o plano no limite, a outra revisão espera também.
    await t.neoterm.chat("bia", "pede");
    await t.neoterm.reviews.sweep();
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(reviewerCalls().length - before, 1, "nada roda antes da renovação");
    offsetMs = 3 * 3_600_000;
    try {
      await t.neoterm.reviews.sweep();
      await waitFor(async () => (await messagesOf("ana")).at(-1)?.text === "ana leu", 30_000);
      await waitFor(async () => (await messagesOf("bia")).at(-1)?.text === "bia leu", 30_000);
    } finally {
      offsetMs = 0;
    }
    const calls = reviewerCalls().slice(before);
    const resumed = calls.find((entry) => argOf(entry, "--resume") === argOf(calls[0]!, "--session-id"));
    assert.ok(resumed, "a rodada continua na mesma sessão");
    assert.match(resumed.prompt, /^A rodada 1 desta revisão foi interrompida/);
    assert.equal((await roundOf(reviewOne!.number, 1))?.status, "done");
  });

});

describe("o texto da fila", () => {
  it("diz quantas estão na frente e quantas precisam terminar", () => {
    assert.equal(queueText(0), "");
    assert.equal(queueText(REVIEWS_AT_ONCE - 1), "", "com uma vaga livre, começa agora");
    assert.equal(queueText(REVIEWS_AT_ONCE), ` Há ${REVIEWS_AT_ONCE} revisões na frente; a sua começa quando uma delas terminar.`);
    assert.equal(queueText(REVIEWS_AT_ONCE + 2), ` Há ${REVIEWS_AT_ONCE + 2} revisões na frente; a sua começa quando 3 delas terminarem.`);
  });
});

describe("a ferramenta e a migration", () => {
  it("a ferramenta aparece no prompt dos agentes e diz quando usar", () => {
    const tools = neotermTools({ db: t.db, bus: t.neoterm.core.bus, review: async () => "" });
    const tool = tools.find((entry) => entry.name === "request_review")!;
    assert.match(tool.description, /depois de implementar e testar/);
    assert.match(tool.description, /não peça de novo/);
    const system = fakeCalls().filter((entry) => entry.agent === "ana").at(-1)!.system;
    assert.match(system, /- request_review: depois de implementar e testar, pede a revisão do commit/);
    assert.match(system, /Na terceira rodada seguida sem aprovação, a decisão vai para a pessoa\. O git dos agentes só sobe o commit aprovado numa revisão do neoterm/);
  });

  it("a migration 0005 só acrescenta a revisão em precisa de você", () => {
    const migration = readFileSync(new URL("../drizzle/0005_trava_de_push.sql", import.meta.url), "utf8").trim();
    assert.equal(migration, "ALTER TABLE `attention` ADD `review_number` integer REFERENCES reviews(number) ON DELETE cascade;");
  });

  it("a migration só cria as tabelas das revisões e das rodadas, com os índices delas", () => {
    const migration = readFileSync(new URL("../drizzle/0004_revisoes.sql", import.meta.url), "utf8");
    const statements = migration.split("--> statement-breakpoint").map((statement) => statement.trim()).filter(Boolean);
    for (const statement of statements) {
      assert.match(statement, /^CREATE (TABLE `(reviews|review_rounds)`|INDEX `review_rounds_\w+`|UNIQUE INDEX `(review_rounds|reviews)_\w+`)/, statement);
    }
  });
});
