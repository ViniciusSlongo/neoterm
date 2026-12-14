import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fakeCalls, makeAgent, makeFolder, ROOT, setScript, startNeoterm, type TestNeoterm, waitFor } from "./harness.ts";
import { answer, call, EXPECTATION, git, skillsRepo, verdict } from "./review-helpers.ts";

const { readSettings, writeSettings } = await import("../src/config.ts");
const { reviewChecks, reviewFindings, reviewRounds, reviews } = await import("../src/db/schema.ts");
const { ensureAgentRow, mainConversation } = await import("../src/store/conversations.ts");
const { CHECK_FILE, CHECKS_AT_ONCE, CHECKS_DIR, checkLog, tailOf } = await import("../src/review/checks.ts");
const { REVIEWS_AT_ONCE } = await import("../src/review/reviews.ts");
const { AGENT_ENV, agentMarker } = await import("../src/runner/claude.ts");
const { AgentProblem, createAgent } = await import("../src/agents/identity.ts");
const { and, asc, eq } = await import("drizzle-orm");

/*
 * A checagem do projeto antes do revisor (src/review/checks.ts): o comando de .neoterm/review-check.sh,
 * lido do commit base, roda numa worktree no commit pedido. Os comandos aqui são de mentira: um que
 * passa, um que falha, um que estoura o teto e um que deixa processos rodando.
 */

/** O teto das checagens neste motor de teste. */
const LIMIT_MS = 4000;

let t: TestNeoterm;
let settings: Awaited<ReturnType<typeof readSettings>>;
before(async () => {
  t = await startNeoterm({ checkLimitMs: LIMIT_MS });
  settings = await readSettings();
  await writeSettings({ ...settings, skills: skillsRepo() });
  for (const slug of ["ana", "bia", "caio", "duda", "eli", "fabi", "gil"]) await makeAgent(slug, {});
});
after(async () => {
  await writeSettings(settings);
  await t.close();
});

type ReviewCheck = typeof reviewChecks.$inferSelect;
type Message = { author: string; text: string; meta: { delivery?: { from: string; title: string } } };
const messagesOf = async (slug: string) => (await t.api<{ messages: Message[] }>(`/agents/${slug}/messages?limit=300`)).body.messages;
const reviewerCalls = () => fakeCalls().filter((entry) => entry.agent === "revisor");
const reviewOf = async (expectation: number) => (await t.db.select().from(reviews).where(eq(reviews.expectationNumber, expectation)))[0]!;
const checksOf = (review: number) => t.db.select().from(reviewChecks).where(eq(reviewChecks.reviewNumber, review)).orderBy(asc(reviewChecks.id));
const checkOf = async (id: number) => (await t.db.select().from(reviewChecks).where(eq(reviewChecks.id, id)))[0];
const roundsOf = (review: number) => t.db.select().from(reviewRounds).where(eq(reviewRounds.reviewNumber, review)).orderBy(asc(reviewRounds.round));
const findingsOf = (review: number) => t.db.select().from(reviewFindings).where(eq(reviewFindings.reviewNumber, review)).orderBy(asc(reviewFindings.checkId), asc(reviewFindings.findingId));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const worktrees = (folder: string) => git(folder, "worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree "));
/** Hoje, no fuso da pessoa (o dos testes). */
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());

/** Um projeto com a checagem na base (sem ela, com `command` undefined). */
function checkedRepo(name: string, command?: string) {
  const folder = realpathSync(makeFolder(name));
  git(folder, "init", "-q", "-b", "main");
  writeFileSync(join(folder, "app.ts"), "export const x = 1;\n");
  if (command !== undefined) {
    mkdirSync(join(folder, ".neoterm"), { recursive: true });
    writeFileSync(join(folder, CHECK_FILE), command);
  }
  git(folder, "add", "-A");
  git(folder, "commit", "-q", "-m", "base");
  return {
    folder,
    base: git(folder, "rev-parse", "HEAD"),
    /** Um commit por cima: o app.ts com este x, e os arquivos dados (null apaga). */
    commit: (x: number, files: Record<string, string | null> = {}) => {
      writeFileSync(join(folder, "app.ts"), `export const x = ${x};\n`);
      for (const [file, content] of Object.entries(files)) {
        if (content === null) rmSync(join(folder, file));
        else {
          mkdirSync(dirname(join(folder, file)), { recursive: true });
          writeFileSync(join(folder, file), content);
        }
      }
      git(folder, "add", "-A");
      git(folder, "commit", "-q", "-m", `x = ${x}`);
      return git(folder, "rev-parse", "HEAD");
    },
  };
}

/** Uma pasta para os comandos de mentira deixarem os pids. */
const scratch = (name: string) => mkdtempSync(join(ROOT, `${name}-`));

/** O agente registra a expectativa e devolve o número. */
async function register(agent: string, folder: string, title: string): Promise<number> {
  setScript({ [agent]: call("register_expectation", { title, folder, text: EXPECTATION }) });
  const outcome = await t.neoterm.chat(agent, "registra");
  return Number(/Expectativa (\d+) registrada/.exec(outcome.text)![1]);
}

/** O agente pede a revisão; os turnos seguintes dele (acordado pela entrega) respondem `afterwards`. */
async function requestReview(agent: string, args: Record<string, unknown>, afterwards: string[] = [], reviewer?: string | string[]): Promise<string> {
  setScript({ [agent]: [call("request_review", args), ...afterwards], ...(reviewer ? { revisor: reviewer } : {}) });
  const outcome = await t.neoterm.chat(agent, "pede a revisão");
  return outcome.text.replace("[request_review] ", "");
}

/** A resposta do request_review quando a checagem vai rodar. */
const checkResponse = (review: number, round: number, expectation: number, base: string, commit: string) =>
  `Revisão ${review}: antes da rodada ${round}, o neoterm roda a checagem do projeto (.neoterm/review-check.sh, como está na base ${base.slice(0, 7)}) numa worktree no commit ${commit.slice(0, 7)}. Se ela passar, a rodada ${round} entra na fila do revisor com o resultado dela (expectativa ${expectation}, versão 1), e o veredito chega nesta conversa. Se falhar, a rodada não abre nem conta como rodada sem aprovação, e o fim da saída chega nesta conversa. Nos dois casos você vai ser acordado. Não peça de novo.`;

describe("sem checagem", () => {
  it("sem o arquivo na base, ou com ele em branco, a rodada abre no pedido, como antes", async () => {
    for (const [name, command] of [
      ["sem-arquivo", undefined],
      ["em-branco", "  \n\n"],
    ] as const) {
      const project = checkedRepo(`checagem-${name}`, command);
      const expectation = await register("ana", project.folder, `sem checagem: ${name}`);
      const commit = project.commit(2);
      const response = await requestReview("ana", { expectation, commit, base: project.base, request: "x", tested: "y" }, [`ana leu ${name}`], answer(verdict(commit, 1)));
      const review = await reviewOf(expectation);
      assert.match(
        response,
        new RegExp(`^Revisão ${review.number}, rodada 1 pedida \\(expectativa ${expectation}, versão 1, commit ${commit.slice(0, 7)}\\)\\. O revisor trabalha numa sessão própria; o veredito chega nesta conversa e você vai ser acordado para continuar\\. Não peça de novo\\.$`),
      );
      assert.deepEqual(await checksOf(review.number), [], "nenhuma checagem");
      await waitFor(async () => (await messagesOf("ana")).at(-1)?.text === `ana leu ${name}`, 15_000);
      assert.equal((await roundsOf(review.number))[0]?.verdictStatus, "mudancas");
    }
  });

  it("um link ou uma pasta no lugar do arquivo: o pedido é recusado, sem checagem nem rodada", async () => {
    for (const [name, mode, place] of [
      ["link", "120000", (folder: string) => symlinkSync("../scripts/check.sh", join(folder, CHECK_FILE))],
      ["pasta", "040000", (folder: string) => writeFileSync(join(folder, CHECK_FILE, "dentro.sh"), "exit 0\n")],
    ] as const) {
      const project = checkedRepo(`checagem-${name}`);
      mkdirSync(join(project.folder, "scripts"));
      writeFileSync(join(project.folder, "scripts", "check.sh"), "#!/bin/bash\nexit 0\n");
      mkdirSync(join(project.folder, name === "pasta" ? CHECK_FILE : ".neoterm"), { recursive: true });
      place(project.folder);
      git(project.folder, "add", "-A");
      git(project.folder, "commit", "-q", "-m", name);
      const base = git(project.folder, "rev-parse", "HEAD");
      const expectation = await register("ana", project.folder, `checagem num ${name}`);
      const commit = project.commit(2);
      const response = await requestReview("ana", { expectation, commit, base, request: "x", tested: "y" });
      assert.equal(response, `Não deu: o ${CHECK_FILE} da base ${base.slice(0, 7)} não é um arquivo comum (modo ${mode}); a checagem precisa ser um arquivo.`);
      assert.deepEqual(await t.db.select().from(reviews).where(eq(reviews.expectationNumber, expectation)), [], "nenhuma revisão");
    }
  });

  it("checagem-<n> é um nome reservado, como revisor-<n>", async () => {
    await assert.rejects(
      createAgent({ slug: "checagem-7", name: "x", title: "", role: "", folders: [] }),
      (error: unknown) => error instanceof AgentProblem && /o nome checagem-7 é reservado: é a marca dos processos da checagem 7, a que roda antes do revisor/.test(error.message),
    );
  });
});

describe("a checagem que falha e a que passa", () => {
  // A checagem da base: dorme 2 s (para o segundo pedido chegar com ela rodando), mostra o app.ts e a
  // pasta, e só passa com x = 3.
  const COMMAND = [
    "#!/bin/bash",
    "sleep 2",
    'echo "app do commit: $(cat app.ts)"',
    'echo "pasta: $(pwd)"',
    'if ! grep -q "x = 3" app.ts; then echo "FALHOU: x não é 3" >&2; exit 3; fi',
    'echo "tudo verde"',
    "",
  ].join("\n");
  let project: ReturnType<typeof checkedRepo>;
  let expectation: number;
  let review: number;
  let failing: string;

  before(async () => {
    project = checkedRepo("checagem-recusa", COMMAND);
    expectation = await register("bia", project.folder, "a suíte precisa passar");
  });

  it("falha: o pedido volta sem rodada, com o comando da base; o autor é acordado com o fim da saída e o log; pedir de novo durante a checagem é recusado", async () => {
    // O commit troca a checagem por uma que passa: vale a da base.
    failing = project.commit(2, { [CHECK_FILE]: "#!/bin/bash\nexit 0\n" });
    const args = { expectation, commit: failing, base: "main~1", request: "a pessoa pediu x = 3", tested: "rodei a suíte" };
    setScript({ bia: [call("request_review", args), call("request_review", args), "bia leu a recusa"] });
    const first = (await t.neoterm.chat("bia", "pede a revisão")).text.replace("[request_review] ", "");
    review = (await reviewOf(expectation)).number;
    assert.equal(first, checkResponse(review, 1, expectation, project.base, failing));
    const again = (await t.neoterm.chat("bia", "pede de novo")).text.replace("[request_review] ", "");
    assert.equal(
      again,
      `Não deu: a checagem antes da rodada 1 da revisão ${review} ainda não terminou; se ela passar, a rodada entra na fila do revisor sem outro pedido, e o resultado chega nesta conversa.`,
    );
    await waitFor(async () => (await messagesOf("bia")).at(-1)?.text === "bia leu a recusa", 20_000);

    const [check] = await checksOf(review);
    assert.deepEqual(
      [check?.status, check?.exitCode, check?.timedOut, check?.round, check?.attempts, check?.delivery, check?.worktree, check?.pgid, check?.base],
      ["failed", 3, false, 1, 1, "done", null, null, project.base],
    );
    assert.equal(check?.command, COMMAND, "o comando da base, não o do commit");
    assert.deepEqual(await roundsOf(review), [], "nenhuma rodada");
    // A saída inteira no log; a worktree, no commit pedido, já foi removida.
    const log = readFileSync(checkLog(check!.id), "utf8");
    assert.match(log, /^app do commit: export const x = 2;$/m);
    assert.match(log, /^FALHOU: x não é 3$/m);
    const folder = /^pasta: (.*)$/m.exec(log)![1]!;
    assert.match(folder, new RegExp(`/neoterm-checagem-${check!.id}-[^/]+$`));
    assert.equal(existsSync(folder), false, "a worktree foi removida");
    assert.deepEqual(worktrees(project.folder), [`worktree ${project.folder}`]);
    assert.equal(git(project.folder, "rev-parse", "HEAD"), failing, "a pasta do autor continua onde estava");
    assert.equal(git(project.folder, "status", "--porcelain"), "");

    // A nota na conversa e o chamado que acordou a bia.
    const note = (await messagesOf("bia")).find((message) => message.meta.delivery?.from === "checagem")!;
    assert.equal(note.meta.delivery?.title, `Checagem da expectativa ${expectation} antes da rodada 1: recusada (saída 3)`);
    assert.match(note.text, new RegExp(`^a suíte precisa passar · commit ${failing.slice(0, 7)}\\. O \\.neoterm/review-check\\.sh saiu com 3 em \\d+ s\\. A rodada 1 não abriu\\.$`));
    const wake = fakeCalls().filter((entry) => entry.agent === "bia").at(-1)!;
    assert.match(
      wake.prompt,
      new RegExp(
        `^\\[Checagem da revisão ${review} antes da rodada 1: recusada \\(saída 3\\)\\]\\n\\nA checagem do projeto recusou o pedido: o \\.neoterm/review-check\\.sh da base ${project.base.slice(0, 7)}, numa worktree no commit ${failing}, saiu com 3 em \\d+ s\\. A rodada 1 não abriu e não conta como rodada sem aprovação\\.\\n\\nO fim da saída:\\n\`\`\`text\\napp do commit: export const x = 2;\\npasta: [^\\n]+\\nFALHOU: x não é 3\\n\`\`\`\\nA saída inteira: ${checkLog(check!.id).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n\\nCorrija e peça de novo com request_review \\(expectativa ${expectation}\\): a checagem roda de novo antes da rodada\\.\\n\\nContinue o que dependia disso e diga para a pessoa o que fez\\.$`,
      ),
    );

    // O achado: bloqueia, da regra hw.testes.suite.
    const [finding] = await findingsOf(review);
    assert.deepEqual(
      [finding?.findingId, finding?.checkId, finding?.level, finding?.angle, finding?.rule, finding?.location, finding?.status, finding?.firstRound, finding?.lastRound],
      [`checagem-${check!.id}`, check!.id, "bloqueia", "testes", "hw.testes.suite", CHECK_FILE, "open", 1, 1],
    );
    assert.match(finding!.text, new RegExp(`^A checagem do projeto saiu com 3 no commit ${failing.slice(0, 7)} \\(em \\d+ s\\); o pedido de revisão foi recusado\\.$`));
    assert.ok(finding!.evidence?.endsWith(`A saída inteira: ${checkLog(check!.id)}`), finding!.evidence ?? "");
  });

  it("list_findings mostra a recusa, com os filtros de projeto, autor, nível, ângulo e período", async () => {
    setScript({ bia: call("list_findings", { folder: project.folder, author: "bia", level: "bloqueia", angle: "testes", since: today(), until: today() }) });
    const listed = (await t.neoterm.chat("bia", "lista")).text.replace(/^\[list_findings\] /, "");
    const [check] = await checksOf(review);
    assert.match(listed, /^1 achado: 1 bloqueia\. Por ângulo: testes 1\./);
    assert.ok(listed.includes(`- Revisão ${review}, checagem-${check!.id} · bloqueia · testes · regra hw.testes.suite · aberto`), listed);
    assert.match(listed, new RegExp(`Expectativa ${expectation}: a suíte precisa passar · autor bia · projeto ${project.folder} · apareceu hoje \\d\\d:\\d\\d \\(checagem antes da rodada 1\\)`));
    assert.ok(listed.includes(`  Local: ${CHECK_FILE}`), listed);
  });

  it("passa: depois de 3 recusas, a rodada 1 abre (sem aviso de rodadas sem aprovação), o revisor recebe o resultado, e as recusas ficam resolvidas", async () => {
    for (const read of ["bia leu a segunda", "bia leu a terceira"]) {
      await requestReview("bia", { expectation, commit: failing, base: project.base, request: "a pessoa pediu x = 3", tested: "rodei" }, [read]);
      await waitFor(async () => (await messagesOf("bia")).at(-1)?.text === read, 20_000);
    }
    const refused = await checksOf(review);
    assert.deepEqual(refused.map((check) => [check.status, check.round]), [["failed", 1], ["failed", 1], ["failed", 1]]);
    assert.deepEqual(await roundsOf(review), [], "as recusas não abrem rodada");

    const passing = project.commit(3);
    const changes = verdict(passing, 1, { achados: [{ id: "A1", nivel: "bloqueia", angulo: "bugs", local: "app.ts:1", achado: "o x devia ser 2" }] });
    const before = reviewerCalls().length;
    const response = await requestReview("bia", { expectation, commit: passing, base: project.base, request: "a pessoa pediu x = 3", tested: "agora sim" }, ["bia leu o veredito"], answer(changes));
    assert.equal(response, checkResponse(review, 1, expectation, project.base, passing), "sem o aviso das 3 rodadas");
    await waitFor(async () => (await messagesOf("bia")).at(-1)?.text === "bia leu o veredito", 25_000);

    const checks = await checksOf(review);
    const passed = checks.at(-1)!;
    assert.deepEqual([passed.status, passed.exitCode, passed.round, passed.delivery, passed.worktree], ["passed", 0, 1, "none", null]);
    const [round] = await roundsOf(review);
    assert.deepEqual(
      [round?.round, round?.commit, round?.base, round?.request, round?.tested, round?.status, round?.verdictStatus],
      [1, passing, project.base, "a pessoa pediu x = 3", "agora sim", "done", "mudancas"],
    );
    // O pedido ao revisor leva o resultado da checagem.
    const prompt = reviewerCalls().slice(before)[0]!.prompt;
    for (const piece of [
      `A checagem do projeto rodou antes desta rodada e passou. Quem rodou foi o neoterm, não o autor: o ${CHECK_FILE} da base ${project.base}, numa worktree no commit ${passing}, saiu com 0 em `,
      `O comando:\n\`\`\`sh\n${COMMAND.trimEnd()}\n\`\`\``,
      "O fim da saída:\n```text\napp do commit: export const x = 3;\npasta: ",
      "tudo verde\n```",
      `A saída inteira: ${checkLog(passed.id)}.`,
      "Use este resultado como evidência do que o comando acima roda: não o rode de novo só para confirmar que passa.",
    ]) {
      assert.ok(prompt.includes(piece), `o prompt tem: ${piece}\n---\n${prompt}`);
    }
    assert.ok(prompt.indexOf("Como o autor testou:\nagora sim") < prompt.indexOf("A checagem do projeto rodou"), "depois de como o autor testou");

    // As três recusas: resolvidas pela checagem que passou; o veredito não as fecha nem as conta.
    const findings = await findingsOf(review);
    assert.deepEqual(
      findings.map((finding) => [finding.findingId, finding.status, finding.closedRound]),
      [
        ["A1", "open", null],
        ...refused.map((check) => [`checagem-${check.id}`, "resolved", 1]),
      ],
    );
    setScript({ bia: call("list_findings", { folder: project.folder, angle: "testes" }) });
    const listed = (await t.neoterm.chat("bia", "lista")).text;
    assert.ok(listed.includes(`checagem-${refused[0]!.id} · bloqueia · testes · regra hw.testes.suite · resolvido: a checagem passou antes da rodada 1`), listed);
  });

  it("get_expectation mostra as checagens e as rodadas, na ordem", async () => {
    setScript({ bia: call("get_expectation", { expectation }) });
    const text = (await t.neoterm.chat("bia", "lê a expectativa")).text;
    const checks = await checksOf(review);
    const failed = `- checagem antes da rodada 1, commit ${failing.slice(0, 7)}: recusada (saída 3), em `;
    const lines = text.split("\n").filter((line) => line.startsWith("- checagem") || line.startsWith("- rodada"));
    assert.equal(lines.length, 5, text);
    for (const line of lines.slice(0, 3)) assert.ok(line.startsWith(failed), line);
    assert.match(lines[3]!, new RegExp(`^- checagem antes da rodada 1, commit ${checks.at(-1)!.commit.slice(0, 7)}: passou, em \\d+ s$`));
    assert.equal(lines[4], `- rodada 1, commit ${checks.at(-1)!.commit.slice(0, 7)}: mudanças (1 bloqueia)`);
  });
});

describe("o veredito não fecha a recusa", () => {
  it("uma rodada que abre sem checagem (a base sem o arquivo) termina, e a recusa continua aberta", async () => {
    // A primeira base não tem o arquivo; a segunda o acrescenta, com uma checagem que falha.
    const project = checkedRepo("checagem-veredito");
    mkdirSync(join(project.folder, ".neoterm"));
    writeFileSync(join(project.folder, CHECK_FILE), "#!/bin/bash\necho vermelho\nexit 1\n");
    git(project.folder, "add", "-A");
    git(project.folder, "commit", "-q", "-m", "checagem");
    const withCheck = git(project.folder, "rev-parse", "HEAD");
    const expectation = await register("caio", project.folder, "recusa e veredito");
    const commit = project.commit(2);
    await requestReview("caio", { expectation, commit, base: withCheck, request: "x", tested: "y" }, ["caio leu a recusa"]);
    await waitFor(async () => (await messagesOf("caio")).at(-1)?.text === "caio leu a recusa", 15_000);
    const review = (await reviewOf(expectation)).number;
    const response = await requestReview("caio", { expectation, commit, base: project.base, request: "x", tested: "y" }, ["caio leu o veredito"], answer(verdict(commit, 1)));
    assert.match(response, new RegExp(`^Revisão ${review}, rodada 1 pedida`));
    await waitFor(async () => (await messagesOf("caio")).at(-1)?.text === "caio leu o veredito", 15_000);
    const findings = await findingsOf(review);
    assert.deepEqual(
      findings.map((finding) => [finding.checkId ? "checagem" : finding.findingId, finding.status]),
      [
        ["A1", "open"],
        ["checagem", "open"],
      ],
    );
  });
});

describe("o teto e o que o comando deixa rodando", () => {
  it(`teto: passou de ${LIMIT_MS / 1000} s, o grupo é encerrado, a worktree removida, e o pedido é recusado`, async () => {
    const pids = scratch("pids-teto");
    const project = checkedRepo("checagem-teto", ["#!/bin/bash", `echo $$ > ${pids}/lider.pid`, "sleep 300 &", `echo $! > ${pids}/sono.pid`, 'echo "esperando"', "wait", ""].join("\n"));
    const expectation = await register("duda", project.folder, "teto da checagem");
    const commit = project.commit(2);
    const started = Date.now();
    await requestReview("duda", { expectation, commit, base: project.base, request: "x", tested: "y" }, ["duda leu o teto"]);
    await waitFor(async () => (await messagesOf("duda")).at(-1)?.text === "duda leu o teto", 30_000);
    assert.ok(Date.now() - started >= LIMIT_MS, "esperou o teto");
    const review = (await reviewOf(expectation)).number;
    const [check] = await checksOf(review);
    assert.deepEqual([check?.status, check?.timedOut, check?.worktree], ["failed", true, null]);
    for (const file of ["lider.pid", "sono.pid"]) {
      const pid = Number(readFileSync(join(pids, file), "utf8"));
      await waitFor(() => !alive(pid), 3000).catch(() => assert.fail(`${file} continua vivo`));
    }
    assert.deepEqual(worktrees(project.folder), [`worktree ${project.folder}`]);
    const note = (await messagesOf("duda")).find((message) => message.meta.delivery?.from === "checagem")!;
    assert.equal(note.meta.delivery?.title, `Checagem da expectativa ${expectation} antes da rodada 1: recusada (passou do teto)`);
    assert.equal(note.text, `teto da checagem · commit ${commit.slice(0, 7)}. O ${CHECK_FILE} passou do teto de ${LIMIT_MS / 1000} s e foi encerrado. A rodada 1 não abriu.`);
    const wake = fakeCalls().filter((entry) => entry.agent === "duda").at(-1)!;
    assert.ok(wake.prompt.includes(`numa worktree no commit ${commit}, passou do teto de ${LIMIT_MS / 1000} s e foi encerrado. A rodada 1 não abriu`), wake.prompt);
    assert.ok(wake.prompt.includes("```text\nesperando\n```"), wake.prompt);
    const [finding] = await findingsOf(review);
    assert.equal(finding?.text, `A checagem do projeto passou do teto de ${LIMIT_MS / 1000} s no commit ${commit.slice(0, 7)} e foi encerrada; o pedido de revisão foi recusado.`);
    assert.deepEqual(await roundsOf(review), []);
  });

  it("roda pelo zsh de login, com o shebang, na worktree e com a marca; o filho no grupo e o neto solto morrem no fim", async () => {
    const pids = scratch("pids-sobra");
    const home = scratch("zdotdir");
    writeFileSync(join(home, ".zprofile"), "export NEOTERM_TESTE_LOGIN=sim\n");
    const grandchild = `const c=require("child_process").spawn(process.execPath,["-e","setTimeout(()=>{},3e5)"],{detached:true,stdio:"ignore"}); require("fs").writeFileSync("${pids}/neto.pid", String(c.pid)); c.unref()`;
    const project = checkedRepo(
      "checagem-sobra",
      [
        "#!/bin/bash",
        'echo "bash=$BASH_VERSION"',
        'echo "login=$NEOTERM_TESTE_LOGIN"',
        'echo "marca=$NEOTERM_AGENT"',
        'echo "pasta=$(pwd)"',
        'echo "app=$(cat app.ts)"',
        "sleep 300 &",
        `echo $! > ${pids}/filho.pid`,
        `"${process.execPath}" -e '${grandchild}'`,
        "exit 0",
        "",
      ].join("\n"),
    );
    const expectation = await register("eli", project.folder, "o que sobra");
    const commit = project.commit(2);
    const previous = process.env.ZDOTDIR;
    process.env.ZDOTDIR = home;
    try {
      await requestReview("eli", { expectation, commit, base: project.base, request: "x", tested: "y" }, ["eli leu"], answer(verdict(commit, 1)));
      const review = (await reviewOf(expectation)).number;
      await waitFor(async () => (await checksOf(review))[0]?.status === "passed", 15_000);
      await waitFor(async () => (await messagesOf("eli")).at(-1)?.text === "eli leu", 15_000);
    } finally {
      if (previous === undefined) delete process.env.ZDOTDIR;
      else process.env.ZDOTDIR = previous;
    }
    const review = (await reviewOf(expectation)).number;
    const [check] = await checksOf(review);
    const log = readFileSync(checkLog(check!.id), "utf8");
    assert.match(log, /^bash=\d+\.\d+/m, "o shebang vale: roda no bash");
    assert.match(log, /^login=sim$/m, "o perfil de login foi lido");
    assert.match(log, new RegExp(`^marca=${agentMarker(`checagem-${check!.id}`)}$`, "m"));
    assert.match(log, /^app=export const x = 2;$/m, "no commit pedido");
    const folder = /^pasta=(.*)$/m.exec(log)![1]!;
    assert.match(folder, new RegExp(`/neoterm-checagem-${check!.id}-[^/]+$`));
    assert.equal(existsSync(folder), false);
    assert.deepEqual(worktrees(project.folder), [`worktree ${project.folder}`]);
    const child = Number(readFileSync(join(pids, "filho.pid"), "utf8"));
    const grandchildPid = Number(readFileSync(join(pids, "neto.pid"), "utf8"));
    await waitFor(() => !alive(child), 3000).catch(() => assert.fail("o filho no grupo continua vivo"));
    await waitFor(() => !alive(grandchildPid), 3000).catch(() => assert.fail("o neto fora do grupo, com a marca, continua vivo"));
  });
});

describe("o teto de checagens ao mesmo tempo", () => {
  it(`no máximo ${CHECKS_AT_ONCE} ao mesmo tempo, separado dos revisores: com os ${REVIEWS_AT_ONCE} revisores ocupados, as checagens rodam`, async () => {
    // Os revisores ocupados: duas rodadas sem checagem, com o revisor demorando.
    // As duas no mesmo projeto e commit: o veredito de uma serve à outra, seja qual for a ordem.
    const shared = checkedRepo("checagem-ocupa");
    const busy: { agent: string; commit: string; expectation: number; base: string }[] = [];
    for (const agent of ["ana", "bia"]) busy.push({ agent, expectation: await register(agent, shared.folder, `ocupa ${agent}`), commit: "", base: shared.base });
    const sharedCommit = shared.commit(2);
    for (const entry of busy) entry.commit = sharedCommit;
    const asking: { agent: string; commit: string; expectation: number; base: string }[] = [];
    for (const agent of ["caio", "duda", "eli"]) {
      const project = checkedRepo(`checagem-vaga-${agent}`, "#!/bin/bash\nsleep 2\nexit 7\n");
      asking.push({ agent, expectation: await register(agent, project.folder, `vaga ${agent}`), commit: project.commit(2), base: project.base });
    }
    setScript({
      revisor: busy.map((entry) => `!dormir 9000\n${answer(verdict(entry.commit, 1))}`),
      ...Object.fromEntries([...busy, ...asking].map((entry) => [entry.agent, [call("request_review", { expectation: entry.expectation, commit: entry.commit, base: entry.base, request: "x", tested: "y" }), `${entry.agent} leu`]])),
    });
    for (const entry of busy) await t.neoterm.chat(entry.agent, "pede");
    const reviewsRunning = async () => (await t.db.select().from(reviewRounds).where(eq(reviewRounds.status, "running"))).length;
    await waitFor(async () => (await reviewsRunning()) === REVIEWS_AT_ONCE);
    const responses: string[] = [];
    for (const entry of asking) responses.push((await t.neoterm.chat(entry.agent, "pede")).text.replace("[request_review] ", ""));
    assert.doesNotMatch(responses[0]!, /na frente/);
    assert.doesNotMatch(responses[1]!, /na frente/);
    assert.match(responses[2]!, /Não peça de novo\. Há 2 checagens na frente; a sua começa quando uma delas terminar\.$/);
    const running = async () => (await t.db.select().from(reviewChecks).where(eq(reviewChecks.status, "running"))).length;
    await waitFor(async () => (await running()) === CHECKS_AT_ONCE);
    assert.equal(await reviewsRunning(), REVIEWS_AT_ONCE, "as checagens rodam com os revisores ocupados");
    const third = (await checksOf((await reviewOf(asking[2]!.expectation)).number))[0]!;
    assert.equal(third.status, "queued", "a terceira espera a vaga");
    // Em nenhum momento três rodam juntas.
    let most = 0;
    await waitFor(async () => {
      most = Math.max(most, await running());
      return (await checkOf(third.id))?.status === "failed";
    }, 20_000);
    assert.ok(most <= CHECKS_AT_ONCE, `no máximo ${CHECKS_AT_ONCE}: ${most}`);
    for (const entry of [...busy, ...asking]) await waitFor(async () => (await messagesOf(entry.agent)).at(-1)?.text === `${entry.agent} leu`, 30_000);
  });
});

describe("nada se perde", () => {
  const groupAlive = (pgid: number) => {
    try {
      process.kill(-pgid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it("restart: o que sobrou é encerrado, a worktree removida, e a checagem roda de novo; a de 3 começos não roda; a recusa devida é entregue", async () => {
    const flag = join(scratch("restart"), "pode-sair");
    // (a) Um motor roda uma checagem lenta e para no meio: o grupo recebe o SIGTERM, e ela fica rodando no banco.
    const slow = checkedRepo("checagem-restart", `#!/bin/bash\nif [ -f "${flag}" ]; then echo "segunda vez"; exit 4; fi\necho "primeira vez"\nsleep 300\n`);
    const slowExpectation = await register("fabi", slow.folder, "restart no meio");
    const slowCommit = slow.commit(2);
    const second = await startNeoterm({ checkLimitMs: 60_000 });
    let interrupted: ReviewCheck;
    try {
      setScript({ fabi: call("request_review", { expectation: slowExpectation, commit: slowCommit, base: slow.base, request: "x", tested: "y" }) });
      await second.neoterm.chat("fabi", "pede");
      const review = (await reviewOf(slowExpectation)).number;
      interrupted = await waitFor(async () => {
        const [check] = await checksOf(review);
        return check?.pgid && existsSync(checkLog(check.id)) && readFileSync(checkLog(check.id), "utf8").includes("primeira vez") ? check : undefined;
      });
    } finally {
      await second.close();
    }
    await waitFor(() => !groupAlive(interrupted.pgid!), 5000);
    const stale = (await checkOf(interrupted.id))!;
    assert.equal(stale.status, "running", "fica para o próximo início");
    assert.ok(stale.worktree && existsSync(stale.worktree), "o motor que parou não limpou");

    // (b) Um motor que caiu: o grupo continua rodando, com um processo marcado fora dele.
    const fabi = await ensureAgentRow(t.db, "fabi");
    const conversationId = (await mainConversation(t.db, fabi.id)).id;
    const make = async (name: string, check: Partial<typeof reviewChecks.$inferInsert>) => {
      const project = checkedRepo(`checagem-${name}`, "#!/bin/bash\nexit 6\n");
      const expectation = await register("fabi", project.folder, name);
      const commit = project.commit(2);
      const [review] = await t.db.insert(reviews).values({ expectationNumber: expectation, agentId: fabi.id, agentSlug: "fabi", folder: project.folder, sessionId: crypto.randomUUID() }).returning();
      const [row] = await t.db
        .insert(reviewChecks)
        .values({ reviewNumber: review!.number, round: 1, expectationVersion: 1, commit, base: project.base, request: "x", tested: "y", conversationId, command: "#!/bin/bash\nexit 6\n", ...check })
        .returning();
      return { project, commit, expectation, check: row! };
    };
    const crashed = await make("caida", { status: "running", attempts: 1, startedAt: new Date() });
    mkdirSync(CHECKS_DIR, { recursive: true });
    const script = join(CHECKS_DIR, `${crashed.check.id}.sh`);
    writeFileSync(script, "#!/bin/bash\nsleep 300\n", { mode: 0o755 });
    const leader = spawn("/bin/bash", [script], { detached: true, stdio: "ignore" });
    leader.unref();
    const worktree = mkdtempSync(join(tmpdir(), `neoterm-checagem-${crashed.check.id}-`));
    git(crashed.project.folder, "worktree", "add", "--detach", worktree, crashed.commit);
    const stray = spawn(process.execPath, ["-e", "setTimeout(() => {}, 300000)"], { detached: true, stdio: "ignore", env: { ...process.env, [AGENT_ENV]: agentMarker(`checagem-${crashed.check.id}`) } });
    stray.unref();
    await t.db.update(reviewChecks).set({ pgid: leader.pid!, worktree }).where(eq(reviewChecks.id, crashed.check.id));
    // (c) A que já começou 3 vezes; (d) a recusa que ficou sem entregar.
    const tired = await make("cansada", { status: "running", attempts: 3, startedAt: new Date() });
    // Ela não roda de novo, então só a varredura do início encerra o que ela deixou.
    const tiredStray = spawn(process.execPath, ["-e", "setTimeout(() => {}, 300000)"], { detached: true, stdio: "ignore", env: { ...process.env, [AGENT_ENV]: agentMarker(`checagem-${tired.check.id}`) } });
    tiredStray.unref();
    const owed = await make("devida", { status: "failed", exitCode: 2, output: "a saída de antes", delivery: "owed", startedAt: new Date(), finishedAt: new Date() });

    writeFileSync(flag, "");
    setScript({ fabi: "fabi leu" });
    const third = await startNeoterm({ checkLimitMs: 60_000 });
    try {
      await third.neoterm.reviews.recover();
      const ids = [interrupted.id, crashed.check.id, tired.check.id, owed.check.id];
      await waitFor(async () => {
        const rows = await Promise.all(ids.map((id) => checkOf(id)));
        return rows.every((row) => row?.delivery === "done");
      }, 30_000);
      await waitFor(async () => (await messagesOf("fabi")).filter((message) => message.text === "fabi leu").length === 4, 20_000);
      await waitFor(() => third.neoterm.core.engine.running.length === 0);
    } finally {
      await third.close();
    }
    // (a) recomeçou do zero e terminou.
    const rerun = (await checkOf(interrupted.id))!;
    assert.deepEqual([rerun.status, rerun.exitCode, rerun.attempts], ["failed", 4, 2]);
    assert.match(readFileSync(checkLog(interrupted.id), "utf8"), /^segunda vez$/m);
    assert.equal(existsSync(stale.worktree!), false, "a worktree antiga foi removida");
    assert.deepEqual(worktrees(slow.folder), [`worktree ${slow.folder}`]);
    // (b) o grupo antigo e o processo marcado morreram; a worktree foi removida; ela rodou de novo.
    await waitFor(() => !alive(leader.pid!), 3000).catch(() => assert.fail("o grupo antigo continua vivo"));
    await waitFor(() => !alive(stray.pid!), 3000).catch(() => assert.fail("o processo marcado fora do grupo continua vivo"));
    assert.equal(existsSync(worktree), false);
    assert.deepEqual(worktrees(crashed.project.folder), [`worktree ${crashed.project.folder}`]);
    const crashedNow = (await checkOf(crashed.check.id))!;
    assert.deepEqual([crashedNow.status, crashedNow.exitCode, crashedNow.attempts], ["failed", 6, 2]);
    // (c) não rodou de novo: erro, sem achado.
    const tiredNow = (await checkOf(tired.check.id))!;
    assert.deepEqual([tiredNow.status, tiredNow.error, tiredNow.attempts], ["error", "o neoterm reiniciou no meio desta checagem vezes demais", 3]);
    assert.deepEqual(await findingsOf(tiredNow.reviewNumber), []);
    await waitFor(() => !alive(tiredStray.pid!), 3000).catch(() => {
      process.kill(tiredStray.pid!, "SIGKILL");
      assert.fail("o processo marcado da checagem que não roda mais continua vivo");
    });
    // As quatro entregas, na conversa da fabi.
    const titles = (await messagesOf("fabi")).filter((message) => message.meta.delivery?.from === "checagem").map((message) => message.meta.delivery!.title);
    for (const [expectation, outcome] of [
      [slowExpectation, "recusada (saída 4)"],
      [crashed.expectation, "recusada (saída 6)"],
      [tired.expectation, "não rodou"],
      [owed.expectation, "recusada (saída 2)"],
    ] as const) {
      assert.ok(titles.includes(`Checagem da expectativa ${expectation} antes da rodada 1: ${outcome}`), `${expectation}: ${titles.join(" | ")}`);
    }
    const tiredWake = fakeCalls().find((entry) => entry.agent === "fabi" && entry.prompt.includes(`Checagem da revisão ${tiredNow.reviewNumber} antes da rodada 1: não rodou`))!;
    assert.match(tiredWake.prompt, /A checagem do projeto não rodou no commit [0-9a-f]{40}: o neoterm reiniciou no meio desta checagem vezes demais\. A rodada 1 não abriu e não conta como rodada sem aprovação\.\n\nQuando der, peça de novo com request_review \(expectativa \d+\): a checagem roda de novo antes da rodada\. Se o erro voltar, avise a pessoa\.\n\nContinue o que dependia disso e diga para a pessoa o que fez\.$/);
  });

  it("a worktree que não abre: o autor recebe o erro, sem achado", async () => {
    const project = checkedRepo("checagem-sem-commit", "#!/bin/bash\nexit 0\n");
    const expectation = await register("gil", project.folder, "commit que sumiu");
    const gil = await ensureAgentRow(t.db, "gil");
    const conversationId = (await mainConversation(t.db, gil.id)).id;
    const [review] = await t.db.insert(reviews).values({ expectationNumber: expectation, agentId: gil.id, agentSlug: "gil", folder: project.folder, sessionId: crypto.randomUUID() }).returning();
    const gone = "0".repeat(40);
    const [check] = await t.db
      .insert(reviewChecks)
      .values({ reviewNumber: review!.number, round: 1, expectationVersion: 1, commit: gone, base: project.base, request: "x", tested: "y", conversationId, command: "#!/bin/bash\nexit 0\n" })
      .returning();
    setScript({ gil: "gil leu o erro" });
    await t.neoterm.reviews.sweep();
    await waitFor(async () => (await checkOf(check!.id))?.delivery === "done", 15_000);
    await waitFor(async () => (await messagesOf("gil")).at(-1)?.text === "gil leu o erro", 15_000);
    const done = (await checkOf(check!.id))!;
    assert.equal(done.status, "error");
    assert.match(done.error ?? "", /^a worktree no commit 0000000 não abriu \(.+\)$/);
    assert.deepEqual(await findingsOf(review!.number), []);
    assert.deepEqual(await roundsOf(review!.number), []);
    assert.deepEqual(worktrees(project.folder), [`worktree ${project.folder}`]);
    const note = (await messagesOf("gil")).find((message) => message.meta.delivery?.from === "checagem")!;
    assert.equal(note.meta.delivery?.title, `Checagem da expectativa ${expectation} antes da rodada 1: não rodou`);
  });
});

describe("um pedido por vez", () => {
  it("dois pedidos juntos da mesma expectativa, um com checagem e outro sem: o primeiro entra, o segundo é recusado", async () => {
    // A primeira base não tem o arquivo; a segunda tem uma checagem que falha.
    const project = checkedRepo("checagem-juntos");
    mkdirSync(join(project.folder, ".neoterm"));
    writeFileSync(join(project.folder, CHECK_FILE), "#!/bin/bash\nsleep 1\nexit 9\n");
    git(project.folder, "add", "-A");
    git(project.folder, "commit", "-q", "-m", "checagem");
    const withCheck = git(project.folder, "rev-parse", "HEAD");
    const expectation = await register("gil", project.folder, "pedidos juntos");
    const commit = project.commit(2);
    const gil = await ensureAgentRow(t.db, "gil");
    const caller = { runId: "teste", agentId: gil.id, slug: "gil", conversationId: (await mainConversation(t.db, gil.id)).id, mode: "interactive", timeZone: "America/Sao_Paulo" } as const;
    setScript({ gil: "gil leu a recusa" });
    const [first, second] = await Promise.allSettled([
      t.neoterm.reviews.request(caller, { expectation, commit, base: withCheck, request: "x", tested: "y" }),
      t.neoterm.reviews.request(caller, { expectation, commit, base: project.base, request: "x", tested: "y" }),
    ]);
    const review = (await reviewOf(expectation)).number;
    assert.equal(first.status, "fulfilled");
    assert.equal(first.status === "fulfilled" && first.value, checkResponse(review, 1, expectation, withCheck, commit));
    assert.equal(second.status, "rejected");
    assert.match(String(second.status === "rejected" && (second.reason as Error).message), new RegExp(`^a checagem antes da rodada 1 da revisão ${review} ainda não terminou`));
    assert.deepEqual(await roundsOf(review), [], "nenhuma rodada ao lado da checagem");
    await waitFor(async () => (await checksOf(review))[0]?.delivery === "done", 15_000);
    await waitFor(async () => (await messagesOf("gil")).at(-1)?.text === "gil leu a recusa", 15_000);
    assert.deepEqual((await checksOf(review)).map((check) => [check.status, check.exitCode]), [["failed", 9]]);
  });
});

describe("o fim da saída", () => {
  it("tira as cores e o que o \\r reescreveu, e fica com as últimas 40 linhas", () => {
    assert.equal(tailOf("a\n\x1b[31mvermelho\x1b[0m\r\nbarra 10%\rbarra 100%\n\n"), "a\nvermelho\nbarra 100%");
    const many = Array.from({ length: 60 }, (_, index) => `linha ${index + 1}`).join("\n");
    const tail = tailOf(many).split("\n");
    assert.equal(tail.length, 40);
    assert.equal(tail[0], "linha 21");
    assert.equal(tailOf("meio de linha\nlinha inteira", true), "linha inteira", "o começo cortado fica de fora");
  });
});

describe("a migration", () => {
  it("só cria a tabela das checagens, com os índices dela, e acrescenta check_id nos achados", () => {
    const migration = readFileSync(new URL("../drizzle/0007_checagem.sql", import.meta.url), "utf8");
    const statements = migration.split("--> statement-breakpoint").map((statement) => statement.trim()).filter(Boolean);
    assert.equal(statements.length, 5);
    assert.match(statements[0]!, /^CREATE TABLE `review_checks` \(/);
    assert.match(statements[0]!, /FOREIGN KEY \(`review_number`\) REFERENCES `reviews`\(`number`\) ON UPDATE no action ON DELETE cascade/);
    assert.equal(statements[1], "CREATE INDEX `review_checks_status_idx` ON `review_checks` (`status`,`created_at`);");
    assert.equal(statements[2], "CREATE INDEX `review_checks_review_idx` ON `review_checks` (`review_number`);");
    assert.equal(statements[3], "CREATE UNIQUE INDEX `review_checks_pending_unique` ON `review_checks` (`review_number`) WHERE status in ('queued', 'running');");
    assert.equal(statements[4], "ALTER TABLE `review_findings` ADD `check_id` integer REFERENCES review_checks(id) ON DELETE cascade;");
  });
});
