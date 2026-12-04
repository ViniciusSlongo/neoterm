import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import { and, eq } from "drizzle-orm";
import { CLAUDE_HOME, makeAgent, ROOT, startNeoterm, type TestNeoterm } from "./harness.ts";

const { countCompaction, readCompactions } = await import("../src/agents/compactions.ts");
const { selectPersonThread } = await import("../src/agents/person-thread.ts");
const { conversations, groupMembers, groups, messages } = await import("../src/db/schema.ts");
const { ensureAgentRow, mainConversation } = await import("../src/store/conversations.ts");

/*
 * A medição da compactação: quanto do que a pessoa escreveu está no resumo de cada compactação, e
 * quanto o agente tem contando o bloco <person_messages>.
 */

const MAIN = fileURLToPath(new URL("../src/cli/main.ts", import.meta.url));
let t: TestNeoterm;
before(async () => {
  t = await startNeoterm();
});
after(() => t.close());

/** 04/12/2026, 10:00 em São Paulo, mais tantos minutos. */
const at = (minute: number) => new Date(Date.UTC(2026, 11, 4, 13, minute));

/** Uma sessão do Claude Code como ele grava: a conversa, as fronteiras da compactação e os resumos. */
function writeSession(session: string, lines: (Record<string, unknown> | string)[]): string {
  const folder = join(CLAUDE_HOME, "projects", "-tmp-projeto-medido");
  mkdirSync(folder, { recursive: true });
  const file = join(folder, `${session}.jsonl`);
  writeFileSync(file, `${lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n")}\n`);
  return file;
}
const boundary = (minute: number, trigger: string, preTokens: number) => ({
  type: "system",
  subtype: "compact_boundary",
  content: "Conversation compacted",
  timestamp: at(minute).toISOString(),
  compactMetadata: { trigger, preTokens },
});
const summary = (text: string) => ({ type: "user", isCompactSummary: true, message: { role: "user", content: text } });
const said = (text: string) => ({ type: "user", message: { role: "user", content: text } });

const SESSION = "5e5510a0-0000-4000-8000-000000000001";
const PERSON = [
  { minute: 0, text: "Regra do projeto: sempre rodar os testes antes de subir para a produção" },
  { minute: 1, text: "O relatório de vendas fecha no dia 30, com o valor bruto e o líquido" },
  { minute: 2, text: "ok" },
  { minute: 3, text: "Me mostra as telas antes de subir, no celular e no desktop" },
  { minute: 11, text: "Agora o prazo da entrega mudou para a sexta-feira que vem" },
  { minute: 12, text: "Use o servidor novo de homologação para os testes da tarde" },
];
const SUMMARY_1 =
  'Summary:\n6. All user messages:\n- "REGRA DO PROJETO: sempre rodar os testes antes de subir para a producao"\n- "Me mostra as telas antes de\nsubir, no celular e no desktop"';
const SUMMARY_2 = 'Summary:\n6. All user messages:\n- "Use o servidor novo de homologação para os testes da tarde"';

describe("a leitura da sessão", () => {
  it("acha cada compactação com o resumo dela, e ignora o resto", async () => {
    const file = writeSession("5e5510a0-0000-4000-8000-0000000000aa", [
      said("uma linha que fala de compact_boundary e de isCompactSummary"),
      { type: "user", note: "compact_boundary", message: { content: "não é fronteira" } },
      '{"type":"system","subtype":"compact_boundary", quebrada',
      summary("resumo sem fronteira antes: fica de fora"),
      boundary(10, "auto", 367_000),
      summary(SUMMARY_1),
      summary("um segundo resumo para a mesma fronteira: fica de fora"),
      said("depois"),
      boundary(20, "manual", 120_000),
      { type: "user", isCompactSummary: true, message: { content: [{ type: "text", text: "parte um" }, { type: "text", text: "parte dois" }] } },
    ]);
    assert.deepEqual(await readCompactions(file), [
      { at: at(10), trigger: "auto", preTokens: 367_000, summary: SUMMARY_1 },
      { at: at(20), trigger: "manual", preTokens: 120_000, summary: "parte um\nparte dois" },
    ]);
  });
});

describe("a conta de uma compactação", () => {
  const person = PERSON.map((message) => ({ at: at(message.minute), text: message.text }));

  it("cita pelo começo da mensagem, sem acento, maiúscula nem quebra de linha; a curta fica fora", () => {
    assert.deepEqual(countCompaction(person, { at: at(10), trigger: "auto", preTokens: 367_000, summary: SUMMARY_1 }), {
      at: at(10),
      trigger: "auto",
      preTokens: 367_000,
      summaryChars: SUMMARY_1.length,
      counted: 3,
      inSummary: 2,
      withBlock: 3,
    });
    const second = countCompaction(person, { at: at(20), trigger: "manual", preTokens: 120_000, summary: SUMMARY_2 });
    assert.deepEqual([second.counted, second.inSummary, second.withBlock], [5, 1, 5]);
  });

  it("a citação é o começo de 40 caracteres: com os 40 no resumo conta, com 39 não", () => {
    const quoted = "a primeira mensagem tem quarenta letras e depois segue sem estar no resumo";
    const partial = "a segunda mensagem aparece no resumo so ate a letra trinta e nove";
    const count = countCompaction([{ at: at(0), text: quoted }, { at: at(1), text: partial }], {
      at: at(10),
      trigger: "auto",
      summary: `- ${quoted.slice(0, 40)}|\n- ${partial.slice(0, 39)}|`,
    });
    assert.deepEqual([count.counted, count.inSummary], [2, 1]);
  });

  it("com o bloco, conta as mais novas que cabiam no teto na hora da compactação e as citadas no resumo", () => {
    const long = Array.from({ length: 20 }, (_, index) => ({ at: at(index), text: `${index} ${"y".repeat(4_500)}` }));
    // As de depois da compactação não entram no bloco daquela compactação, nem tiram as de antes dele.
    const later = Array.from({ length: 5 }, (_, index) => ({ at: at(40 + index), text: `depois ${index} ${"w".repeat(4_500)}` }));
    const { omitted } = selectPersonThread(long);
    assert.ok(omitted > 1, "o teto deixa algumas de fora");
    const count = countCompaction([...long, ...later], { at: at(30), trigger: "auto", summary: long[0]!.text.slice(0, 60) });
    assert.deepEqual([count.counted, count.inSummary, count.withBlock], [20, 1, 20 - omitted + 1]);
  });
});

describe("as compactações de cada agente, pelo motor", () => {
  let groupSession = "";

  before(async () => {
    await makeAgent("medido");
    const row = await ensureAgentRow(t.db, "medido");
    const conversation = await mainConversation(t.db, row.id);
    await t.db.update(conversations).set({ claudeSessionId: SESSION }).where(eq(conversations.id, conversation.id));
    await t.db.insert(messages).values(PERSON.map((message) => ({ conversationId: conversation.id, author: "person" as const, text: message.text, createdAt: at(message.minute) })));
    // A resposta do agente não conta: só o que a pessoa escreveu.
    await t.db.insert(messages).values({ conversationId: conversation.id, author: "agent", agentId: row.id, text: "O relatório de vendas fecha no dia 30, anotado", createdAt: at(4) });
    writeSession(SESSION, [said("oi"), boundary(10, "auto", 367_000), summary(SUMMARY_1), said("segue"), boundary(20, "manual", 120_000), summary(SUMMARY_2)]);

    // Uma conversa arquivada, com outra sessão, não entra.
    await t.db.insert(conversations).values({ agentId: row.id, claudeSessionId: "5e5510a0-0000-4000-8000-0000000000cc", archivedAt: at(0) });
    writeSession("5e5510a0-0000-4000-8000-0000000000cc", [boundary(1, "auto", 367_000), summary("arquivada")]);

    await makeAgent("sumido");
    const lost = await ensureAgentRow(t.db, "sumido");
    await t.db.update(conversations).set({ claudeSessionId: "5e5510a0-0000-4000-8000-0000000000ff" }).where(eq(conversations.id, (await mainConversation(t.db, lost.id)).id));

    const folder = join(ROOT, "projeto-medicao");
    mkdirSync(folder, { recursive: true });
    await makeAgent("ga6");
    await makeAgent("gb6");
    const created = await t.api("/groups", { body: { slug: "medicao", folder, members: ["ga6", "gb6"], coordinator: "ga6" } });
    assert.equal(created.status, 201);
    const [group] = await t.db.select().from(groups).where(eq(groups.slug, "medicao"));
    const ga6 = await ensureAgentRow(t.db, "ga6");
    groupSession = "5e5510a0-0000-4000-8000-0000000000bb";
    await t.db.update(groupMembers).set({ claudeSessionId: groupSession }).where(and(eq(groupMembers.groupId, group!.id), eq(groupMembers.agentId, ga6.id)));
    const [groupConversation] = await t.db.select().from(conversations).where(eq(conversations.groupId, group!.id));
    await t.db.insert(messages).values({ conversationId: groupConversation!.id, author: "person", text: "Regra do grupo: cada um testa o próprio código", createdAt: at(0) });
    writeSession(groupSession, [boundary(5, "auto", 367_500), summary("Summary: nada citado")]);
  });

  type Report = { agent: string; group?: string; session: string; missing?: true; compactions: { at: string; counted: number; inSummary: number; withBlock: number; preTokens?: number }[] };
  const reportsOf = async (query = "") => (await t.api<{ timezone: string; reports: Report[] }>(`/compactions${query}`)).body.reports;

  it("de um agente: a sessão dele, compactação por compactação", async () => {
    const [report, ...rest] = await reportsOf("?agent=medido");
    assert.equal(rest.length, 0);
    assert.equal(report?.agent, "medido");
    assert.equal(report?.session, SESSION);
    assert.deepEqual(
      report?.compactions.map((compaction) => [compaction.at, compaction.preTokens, compaction.counted, compaction.inSummary, compaction.withBlock]),
      [
        [at(10).toISOString(), 367_000, 3, 2, 3],
        [at(20).toISOString(), 120_000, 5, 1, 5],
      ],
    );
  });

  it("num grupo, a sessão do agente no grupo; sem sessão, ninguém; sem o arquivo, avisa", async () => {
    assert.deepEqual(
      (await reportsOf("?agent=ga6")).map((report) => [report.agent, report.group, report.compactions.map((compaction) => [compaction.counted, compaction.inSummary, compaction.withBlock])]),
      [["ga6", "medicao", [[1, 0, 1]]]],
    );
    assert.deepEqual(await reportsOf("?agent=gb6"), []);
    await makeAgent("novato");
    assert.deepEqual(await reportsOf("?agent=novato"), [], "agente que nunca conversou");
    const all = await reportsOf();
    assert.deepEqual(
      all.map((report) => [report.agent, report.group ?? null, report.missing ?? false]),
      [
        ["medido", null, false],
        ["sumido", null, true],
        ["ga6", "medicao", false],
      ],
    );
  });

  it("agente que não existe é 404", async () => {
    const missing = await t.api("/compactions?agent=ninguem");
    assert.equal(missing.status, 404);
  });

  it("o terminal mostra cada compactação numa linha", async () => {
    const run = await new Promise<{ code: number | null; out: string }>((resolve) => {
      const child = spawn(process.execPath, [MAIN, "compactions", "medido"], {
        env: { ...process.env, NO_COLOR: "1", NEOTERM_PORT: new URL(t.base).port },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
      child.once("close", (code) => resolve({ code, out }));
    });
    assert.equal(run.code, 0, run.out);
    const [title, first, second] = run.out.trimEnd().split("\n");
    assert.equal(title, `medido · sessão ${SESSION.slice(0, 8)}`);
    assert.match(first!, new RegExp(`^  \\d\\d/\\d\\d/\\d{4} \\d\\d:\\d\\d · 367\\.000 tokens · resumo de ${SUMMARY_1.length} caracteres · da pessoa, 3: 2 no resumo \\(67%\\), 3 com o bloco \\(100%\\)$`));
    assert.match(second!, / · 120\.000 tokens · resumo de \d+ caracteres · da pessoa, 5: 1 no resumo \(20%\), 5 com o bloco \(100%\)$/);
  });
});

describe("a sonda, com um claude de mentira", () => {
  const fake = fileURLToPath(new URL("./fixtures/fake-claude-probe.mjs", import.meta.url));
  const scratch = join(ROOT, "sonda-tmp");
  const projects = join(CLAUDE_HOME, "projects");
  // Uma pasta de outra sonda, que não é desta rodada: fica.
  const other = join(projects, "-tmp-neoterm-sonda-velha-1");

  before(() => {
    mkdirSync(scratch, { recursive: true });
    mkdirSync(other, { recursive: true });
  });

  const probe = (env: Record<string, string> = {}) =>
    new Promise<{ code: number | null; out: string }>((resolve) => {
      const child = spawn(process.execPath, [MAIN, "compactions", "--probe"], {
        env: { ...process.env, NO_COLOR: "1", NEOTERM_CLAUDE_BIN: fake, TMPDIR: scratch, ...env },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
      child.once("close", (code) => resolve({ code, out }));
    });
  /** O que sobrou da sonda: a pasta do projeto em ~/.claude/projects e a pasta temporária. */
  const leftovers = () => ({
    projects: readdirSync(projects).filter((name) => name.includes("neoterm-sonda-") && join(projects, name) !== other),
    scratch: readdirSync(scratch).filter((name) => !name.endsWith(".md")),
  });

  it("confere os dois resumos e apaga a sessão e a pasta do projeto", async () => {
    const run = await probe();
    assert.equal(run.code, 0, run.out);
    assert.match(run.out, /resumo 2: [\d.]+ caracteres/);
    assert.match(run.out, /tudo nos dois resumos/);
    assert.deepEqual(leftovers(), { projects: [], scratch: [] });
    assert.ok(existsSync(other), "a pasta de outra sonda fica");
  });

  it("com um turno que falha no meio, também apaga tudo", async () => {
    const run = await probe({ FAKE_PROBE_FAIL_AT: "3" });
    assert.equal(run.code, 1, run.out);
    assert.match(run.out, /o claude não respondeu a "Estado: expectativa 113.*erro de mentira no turno/);
    assert.deepEqual(leftovers(), { projects: [], scratch: [] });
    assert.ok(existsSync(other), "a pasta de outra sonda fica");
  });

  it("com a pasta do projeto num nome que ela não reconhece, apaga ao menos o arquivo da sessão", async () => {
    const renamed = join(projects, "-pasta-com-outro-nome");
    const run = await probe({ FAKE_PROBE_PROJECT: "-pasta-com-outro-nome" });
    assert.equal(run.code, 0, run.out);
    assert.deepEqual(readdirSync(renamed), ["memory"], "a pasta fica, mas sem a sessão");
    assert.deepEqual(leftovers(), { projects: [], scratch: [] });
  });
});
