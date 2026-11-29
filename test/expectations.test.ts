import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { fakeCalls, makeAgent, makeFolder, setScript, startNeoterm, type TestNeoterm } from "./harness.ts";

const { expectations, expectationVersions } = await import("../src/db/schema.ts");
const { reviseExpectation, ExpectationRefused } = await import("../src/review/expectations.ts");
const { ensureAgentRow } = await import("../src/store/conversations.ts");
const { neotermTools } = await import("../src/mcp/tools.ts");
const { eq } = await import("drizzle-orm");

/*
 * O registro da expectativa: o agente registra o texto da skill hw:expectativa, recebe um número, e
 * cada mudança é uma versão nova, com o que mudou, por quê e quem pediu.
 */

let t: TestNeoterm;
let project: string;
before(async () => {
  t = await startNeoterm();
  await makeAgent("ana", {});
  await makeAgent("bia", {});
  project = makeFolder("projeto-crm");
});
after(() => t.close());

const call = (tool: string, args: Record<string, unknown>) => `!mcp ${tool} ${JSON.stringify(args)}`;
/** O agente chama a ferramenta pelo MCP; devolve a resposta dela. */
async function use(agent: string, tool: string, args: Record<string, unknown>): Promise<string> {
  setScript({ [agent]: call(tool, args) });
  const outcome = await t.neoterm.chat(agent, `usa ${tool}`);
  setScript({});
  return outcome.text.replace(`[${tool}] `, "");
}

const TEXT_V1 = `## Expectativa: filtro por status

**Objetivo.** A lista de pedidos filtra por status.

**Resultados esperados.**
- E1. Com o filtro "aberto", a lista mostra só os pedidos abertos.
- E2. O filtro fica na URL.
- E3. pendente: o filtro "atrasado" conta dias úteis ou corridos?

**Como verificar.**
- E1 e E2: teste de tela com três pedidos.

**Fora de escopo.** A exportação em CSV.

**Regras de negócio.**
- Pedido aberto é o que não foi faturado (fonte: a pessoa em 28/11/2026).
`;
const TEXT_V2 = TEXT_V1.replace("- E3. pendente: o filtro \"atrasado\" conta dias úteis ou corridos?\n", "- E3. O filtro \"atrasado\" conta dias úteis.\n").replace(
  "- E1 e E2: teste de tela com três pedidos.",
  "- E1 a E3: teste de tela com três pedidos.",
);

describe("o registro da expectativa", () => {
  it("registra a versão 1, com o número, e guarda os itens lidos do texto", async () => {
    const answer = await use("ana", "register_expectation", { title: "filtro por status", folder: `${project}/`, text: TEXT_V1 });
    assert.equal(
      answer,
      "Expectativa 1 registrada (versão 1, itens E1 a E3 (1 pendente: E3)). Use o número 1 ao pedir revisão; para mudar a expectativa, revise_expectation.",
    );
    const [head] = await t.db.select().from(expectations).where(eq(expectations.number, 1));
    assert.deepEqual([head?.title, head?.folder, head?.agentSlug], ["filtro por status", project, "ana"]);
    const [version] = await t.db.select().from(expectationVersions).where(eq(expectationVersions.number, 1));
    assert.equal(version?.version, 1);
    assert.equal(version?.text, TEXT_V1.trim());
    assert.deepEqual(
      version?.items.map((item) => [item.id, item.pending, item.verify]),
      [
        ["E1", false, "teste de tela com três pedidos."],
        ["E2", false, "teste de tela com três pedidos."],
        ["E3", true, null],
      ],
    );
    assert.equal(version?.changeWhat, null);
  });

  it("recusa o texto fora do formato, com tudo o que falta, e não grava nada", async () => {
    const answer = await use("ana", "register_expectation", {
      title: "sem formato",
      folder: project,
      text: "**Resultados esperados.**\n- E1. Uma coisa.\n\n**Regras de negócio.**\n- Desconto de 10%.",
    });
    assert.equal(
      answer,
      'Não deu: o texto não está no formato da skill hw:expectativa: falta a seção "Objetivo"; falta a seção "Como verificar"; falta a seção "Fora de escopo"; regra de negócio sem fonte: "Desconto de 10%.". Conserte e mande de novo; nada foi gravado.',
    );
    assert.equal((await t.db.select().from(expectations)).length, 1);
    assert.match(await use("ana", "register_expectation", { title: "x", folder: "projeto", text: TEXT_V1 }), /^Não deu: diga a pasta do projeto, um caminho absoluto\.$/);
  });

  it("muda com uma versão nova; a anterior fica igual; sem motivo, sem mudança ou de outro agente, recusa", async () => {
    const missing = await use("ana", "revise_expectation", { expectation: 1, text: TEXT_V2, what: "E3 deixou de ser pendente", why: " ", requested_by: "a pessoa" });
    assert.equal(missing, "Não deu: toda mudança diz o que mudou, por quê e quem pediu; faltou por quê.");
    const same = await use("ana", "revise_expectation", { expectation: 1, text: `${TEXT_V1}\n\n`, what: "nada", why: "nada", requested_by: "eu" });
    assert.equal(same, "Não deu: a expectativa 1 já está com esse texto (versão 1).");
    const other = await use("bia", "revise_expectation", { expectation: 1, text: TEXT_V2, what: "x", why: "y", requested_by: "z" });
    assert.equal(other, 'Não deu: só ana, que registrou a expectativa 1, grava uma versão nova; peça a ele (o pedido vai em "quem pediu").');

    const revised = await use("ana", "revise_expectation", {
      expectation: 1,
      text: TEXT_V2,
      what: "E3 deixou de ser pendente: conta dias úteis.",
      why: "a pessoa respondeu a pergunta do E3.",
      requested_by: "a pessoa em 29/11/2026",
    });
    assert.equal(revised, "Expectativa 1: versão 2, itens E1 a E3 registrada. A versão 1 continua guardada.");
    const versions = await t.db.select().from(expectationVersions).where(eq(expectationVersions.number, 1)).orderBy(expectationVersions.version);
    assert.equal(versions.length, 2);
    assert.equal(versions[0]?.text, TEXT_V1.trim(), "a versão 1 não mudou");
    assert.deepEqual(
      [versions[1]?.changeWhat, versions[1]?.changeWhy, versions[1]?.changeBy],
      ["E3 deixou de ser pendente: conta dias úteis.", "a pessoa respondeu a pergunta do E3.", "a pessoa em 29/11/2026"],
    );
    assert.equal(versions[1]?.items.find((item) => item.id === "E3")?.pending, false);
    // Um item que sai é dito na resposta.
    const fewer = await use("ana", "revise_expectation", {
      expectation: 1,
      text: TEXT_V2.replace('- E3. O filtro "atrasado" conta dias úteis.\n', "").replace("- E1 a E3:", "- E1 e E2:"),
      what: "E3 saiu.",
      why: "o filtro atrasado virou outra tarefa.",
      requested_by: "a pessoa em 29/11/2026",
    });
    assert.equal(fewer, "Expectativa 1: versão 3, itens E1 e E2 registrada. A versão 2 continua guardada. Saiu o item E3.");
  });

  it("lê a versão atual ou uma pedida, com o histórico; número que não existe é recusado", async () => {
    const current = await use("bia", "get_expectation", { expectation: 1 });
    assert.match(current, /^Expectativa 1: filtro por status\nProjeto: .*projeto-crm · registrada por ana, hoje \d\d:\d\d · 3 versões\nEsta é a versão 3, itens E1 e E2 \(a atual\)\.\n\n## Expectativa: filtro por status/);
    assert.match(current, /\nMudanças:\n- versão 2, hoje \d\d:\d\d: E3 deixou de ser pendente: conta dias úteis\. Por quê: a pessoa respondeu a pergunta do E3\. Quem pediu: a pessoa em 29\/11\/2026\n- versão 3, hoje \d\d:\d\d: E3 saiu\./);
    const first = await use("bia", "get_expectation", { expectation: 1, version: 1 });
    assert.match(first, /Esta é a versão 1, itens E1 a E3 \(1 pendente: E3\)\.\n\n## Expectativa/);
    assert.match(first, /pendente: o filtro "atrasado"/);
    assert.equal(await use("bia", "get_expectation", { expectation: 9 }), "Não deu: não existe expectativa 9.");
    assert.equal(await use("bia", "get_expectation", { expectation: 1, version: 7 }), "Não deu: a expectativa 1 tem 3 versões.");
  });

  it("o motor mostra as expectativas por HTTP, só para ler", async () => {
    await use("bia", "register_expectation", { title: "outro projeto", folder: makeFolder("projeto-erp"), text: TEXT_V1 });
    const all = (await t.api<{ expectations: { number: number; title: string; versions: number; items: number; pending: number }[] }>("/expectations")).body.expectations;
    assert.deepEqual(
      all.map((entry) => [entry.number, entry.title, entry.versions, entry.items, entry.pending]),
      [
        [2, "outro projeto", 1, 3, 1],
        [1, "filtro por status", 3, 2, 0],
      ],
    );
    const crm = (await t.api<{ expectations: { number: number }[] }>(`/expectations?folder=${encodeURIComponent(project)}`)).body.expectations;
    assert.deepEqual(crm.map((entry) => entry.number), [1]);
    const detail = await t.api<{ expectation: { title: string }; versions: { version: number; items: unknown[] }[] }>("/expectations/1");
    assert.equal(detail.status, 200);
    assert.deepEqual(detail.body.versions.map((entry) => [entry.version, entry.items.length]), [
      [1, 3],
      [2, 3],
      [3, 2],
    ]);
    assert.equal((await t.api("/expectations/99")).status, 404);
    assert.equal((await t.api("/expectations/abc")).status, 400);
  });

  it("as ferramentas aparecem no prompt dos agentes e dizem quando usar", () => {
    const tools = neotermTools({ db: t.db, bus: t.neoterm.core.bus });
    const named = (name: string) => tools.find((tool) => tool.name === name)!;
    assert.match(named("register_expectation").description, /antes de editar qualquer arquivo/);
    assert.match(named("revise_expectation").description, /Nunca mude a expectativa para caber no que o código acabou fazendo\./);
    assert.match(named("get_expectation").description, /histórico das mudanças/);
    const system = fakeCalls().filter((entry) => entry.agent === "ana").at(-1)!.system;
    assert.match(system, /- register_expectation, revise_expectation e get_expectation: a expectativa de cada tarefa que vai terminar em commit/);
  });

  it("duas mudanças ao mesmo tempo: uma passa, a outra é recusada para ler de novo", async () => {
    const created = await use("ana", "register_expectation", { title: "corrida", folder: project, text: TEXT_V1 });
    const number = Number(/Expectativa (\d+)/.exec(created)![1]);
    const ana = await ensureAgentRow(t.db, "ana");
    const change = (text: string, what: string) => reviseExpectation(t.db, { agentId: ana.id, number, text, what, why: "teste", by: "a pessoa" });
    const results = await Promise.allSettled([
      change(TEXT_V1.replace("A exportação em CSV.", "A exportação em CSV e em PDF."), "fora de escopo maior"),
      change(TEXT_V1.replace("A exportação em CSV.", "Nada de exportação."), "fora de escopo outro"),
    ]);
    assert.deepEqual(results.map((result) => result.status).sort(), ["fulfilled", "rejected"]);
    const refused = results.find((result) => result.status === "rejected") as PromiseRejectedResult;
    assert.ok(refused.reason instanceof ExpectationRefused);
    assert.equal(refused.reason.message, `a expectativa ${number} mudou enquanto você escrevia; leia com get_expectation e refaça`);
    const versions = await t.db.select().from(expectationVersions).where(eq(expectationVersions.number, number));
    assert.equal(versions.length, 2);
  });

  it("a migration só cria as duas tabelas e o índice delas", () => {
    const migration = readFileSync(new URL("../drizzle/0003_registro_da_expectativa.sql", import.meta.url), "utf8");
    const statements = migration.split("--> statement-breakpoint").map((statement) => statement.trim()).filter(Boolean);
    assert.deepEqual(
      statements.map((statement) => statement.split("\n")[0]),
      ["CREATE TABLE `expectation_versions` (", "CREATE TABLE `expectations` (", "CREATE INDEX `expectations_folder_idx` ON `expectations` (`folder`,`created_at`);"],
    );
  });
});
