import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { fakeCalls, makeAgent, makeFolder, setScript, startNeoterm, type TestNeoterm, waitFor } from "./harness.ts";

const { consults } = await import("../src/db/schema.ts");
const { CONSULT_MAX_PENDING, questionHash } = await import("../src/agents/consults.ts");
const { ensureAgentRow, mainConversation } = await import("../src/store/conversations.ts");
const { neotermTools } = await import("../src/mcp/tools.ts");
const { eq, like } = await import("drizzle-orm");

/*
 * A fila das consultas entre agentes: quem pergunta a um agente ocupado não é recusado; a pergunta
 * espera no banco, roda quando ele fica livre, e a resposta chega a quem perguntou.
 */

// O relógio do motor, para passar da renovação do plano sem esperar por ela.
let offsetMs = 0;
let t: TestNeoterm;
before(async () => {
  t = await startNeoterm({ askWaitMs: 2500, now: () => new Date(Date.now() + offsetMs) });
  for (const slug of ["ana", "bia", "caio", "duda"]) await makeAgent(slug, {});
});
after(() => t.close());

type Message = { author: string; text: string; createdAt: string; meta: { fromAgent?: string; delivery?: { from: string; title: string } } };
const messagesOf = async (slug: string) => (await t.api<{ messages: Message[] }>(`/agents/${slug}/messages?limit=200`)).body.messages;
const lastCall = (agent: string) => fakeCalls().filter((call) => call.agent === agent).at(-1)!;
const running = (slug: string) => t.neoterm.core.engine.running.includes(slug);
const ask = (agent: string, question: string) => `!mcp ask_agent ${JSON.stringify({ agent, question })}`;
const consultOf = async (question: string) => (await t.db.select().from(consults).where(eq(consults.question, question)))[0];
/**
 * O aviso de limite como o Claude Code escreve, com a renovação daqui a uma hora: as perguntas
 * adiadas por ele andam depois da renovação, e muito antes do prazo de 24 h da fila.
 */
const LIMIT_RESET = new Date(Math.floor((Date.now() + 60 * 60_000) / 60_000) * 60_000);
const LIMIT = `You've hit your 5-hour limit · resets ${new Intl.DateTimeFormat("en-US", { timeZone: "America/Sao_Paulo", hour: "numeric", minute: "2-digit", hour12: true })
  .format(LIMIT_RESET)
  .replace(/[\s\u202f]?([AP]M)/i, (_, half: string) => half.toLowerCase())} (America/Sao_Paulo)`;
const RETRY = new Date(LIMIT_RESET.getTime() + 60_000);
/** O relógio do motor depois da renovação e antes do prazo de 24 h da fila. */
const AFTER_RENEWAL_MS = 3 * 3_600_000;
const HOURS = 3_600_000;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Deixa o agente ocupado num turno da conversa direta; devolve o fim dele (num objeto, para o await não esperar o turno). */
async function keepBusy(slug: string) {
  const busy = t.neoterm.chat(slug, "trabalha um pouco");
  await waitFor(() => running(slug));
  return { done: busy };
}

describe("a fila das consultas", () => {
  it("perguntas ao mesmo agente ocupado rodam na ordem de chegada", async () => {
    setScript({
      caio: ["!dormir 1500\nocupado", "para a ana", "para a bia", "para a duda"],
      ana: [ask("caio", "primeira?"), "ana recebeu"],
      bia: [ask("caio", "segunda?"), "bia recebeu"],
      duda: [ask("caio", "terceira?"), "duda recebeu"],
    });
    const { done: busy } = await keepBusy("caio");
    const first = await t.neoterm.chat("ana", "pergunta ao caio");
    assert.match(first.text, /Na fila: caio está ocupado agora, e sua pergunta entrou na fila dele\. Ela vai para ele/);
    const second = await t.neoterm.chat("bia", "pergunta ao caio");
    assert.match(second.text, /Na fila: caio está ocupado agora, e sua pergunta entrou na fila dele \(1 pergunta na frente da sua\)\./);
    const third = await t.neoterm.chat("duda", "pergunta ao caio");
    assert.match(third.text, /\(2 perguntas na frente da sua\)\./);
    await busy;
    for (const slug of ["ana", "bia", "duda"]) await waitFor(async () => (await messagesOf(slug)).at(-1)?.text === `${slug} recebeu`);
    assert.deepEqual(
      (await messagesOf("caio")).slice(-7).map((message) => message.text),
      ["ocupado", "primeira?", "para a ana", "segunda?", "para a bia", "terceira?", "para a duda"],
    );
    assert.match((await messagesOf("ana")).find((message) => message.meta.delivery)!.text, /caio respondeu:\n\npara a ana$/);
    assert.match((await messagesOf("bia")).find((message) => message.meta.delivery)!.text, /caio respondeu:\n\npara a bia$/);
    setScript({});
  });

  it("a mensagem da pessoa ao consultado vai antes das perguntas que estão na fila dele", async () => {
    setScript({
      caio: ["!dormir 1500\nocupado", "para a pessoa", "para a ana", "para a bia"],
      ana: [ask("caio", "primeiro a pessoa?"), "ana recebeu"],
      bia: [ask("caio", "e depois?"), "bia recebeu"],
    });
    const { done: busy } = await keepBusy("caio");
    assert.match((await t.neoterm.chat("ana", "pergunta ao caio")).text, /Na fila/);
    assert.match((await t.neoterm.chat("bia", "pergunta ao caio")).text, /Na fila/);
    // A pessoa escreve ao caio enquanto ele ainda trabalha: a mensagem dela espera só o turno dele.
    const person = t.neoterm.chat("caio", "e para mim?");
    await busy;
    assert.equal((await person).text, "para a pessoa");
    await waitFor(async () => (await messagesOf("bia")).at(-1)?.text === "bia recebeu");
    assert.deepEqual(
      (await messagesOf("caio")).slice(-7).map((message) => message.text),
      ["ocupado", "e para mim?", "para a pessoa", "primeiro a pessoa?", "para a ana", "e depois?", "para a bia"],
    );
    setScript({});
  });

  it("a mesma pergunta, enquanto espera, não entra duas vezes", async () => {
    setScript({ caio: ["!dormir 1500\nocupado", "respondi uma vez"], ana: [ask("caio", "repetida?"), ask("caio", "repetida?"), "ana recebeu"] });
    const { done: busy } = await keepBusy("caio");
    assert.match((await t.neoterm.chat("ana", "pergunta")).text, /Na fila: caio está ocupado agora/);
    const twin = await t.neoterm.chat("ana", "pergunta de novo");
    assert.match(twin.text, /\[ask_agent\] Na fila: essa pergunta já está na fila de caio; a resposta chega nesta conversa e você vai ser acordado para continuar; não pergunte de novo\./);
    await busy;
    await waitFor(async () => (await messagesOf("ana")).at(-1)?.text === "ana recebeu");
    const rows = await t.db.select().from(consults).where(eq(consults.question, "repetida?"));
    assert.equal(rows.length, 1);
    assert.equal(fakeCalls().filter((call) => call.agent === "caio" && call.prompt.includes("repetida?")).length, 1);
    setScript({});
  });

  it("a mesma pergunta feita da conversa direta e de um grupo é respondida nas duas", async () => {
    await t.api("/groups", { body: { slug: "dupla", folder: makeFolder("grupo-dupla"), members: ["ana", "bia"] } });
    setScript({
      caio: ["!dormir 1500\nocupado", "status na direta", "status no grupo"],
      ana: [ask("caio", "qual o status?"), ask("caio", "qual o status?"), "ana viu na direta", "ana viu no grupo"],
    });
    const { done: busy } = await keepBusy("caio");
    assert.match((await t.neoterm.chat("ana", "pergunta ao caio")).text, /Na fila: caio está ocupado agora/);
    await t.api("/groups/dupla/messages", { body: { text: "@ana pergunta ao caio" } });
    const groupMessages = async () => (await t.api<{ messages: Message[] }>("/groups/dupla/messages")).body.messages;
    await waitFor(async () => (await groupMessages()).some((message) => /Na fila: caio já tem perguntas na fila|Na fila: caio está ocupado agora/.test(message.text)));
    await busy;
    await waitFor(async () => (await groupMessages()).at(-1)?.text === "ana viu no grupo");
    await waitFor(async () => (await messagesOf("ana")).some((message) => message.text === "ana viu na direta"));
    assert.equal((await t.db.select().from(consults).where(eq(consults.question, "qual o status?"))).length, 2);
    assert.match((await messagesOf("ana")).find((message) => message.meta.delivery?.from === "caio" && message.text.includes("qual o status?"))!.text, /caio respondeu:\n\nstatus na direta$/);
    assert.match((await groupMessages()).find((message) => message.text.startsWith("ana perguntou a caio: qual o status?"))!.text, /caio respondeu:\n\nstatus no grupo$/);
    setScript({});
  });

  it(`quem tem ${CONSULT_MAX_PENDING} perguntas esperando resposta não põe mais uma na fila`, async () => {
    const ana = await ensureAgentRow(t.db, "ana");
    const duda = await ensureAgentRow(t.db, "duda");
    const conversation = await mainConversation(t.db, ana.id);
    for (let index = 1; index <= CONSULT_MAX_PENDING; index++) {
      const question = `teto ${index}?`;
      await t.db.insert(consults).values({
        fromAgentId: ana.id,
        fromSlug: "ana",
        toAgentId: duda.id,
        toSlug: "duda",
        conversationId: conversation.id,
        question,
        questionHash: questionHash(question),
      });
    }
    const refused = await t.neoterm.chat("ana", ask("bia", "mais uma?"));
    assert.match(refused.text, /Não deu: você já tem 5 perguntas esperando resposta de outros agentes; espere elas chegarem\./);
    assert.equal(await consultOf("mais uma?"), undefined);
    await t.db.delete(consults).where(like(consults.question, "teto %"));
  });

  it("a consulta que para no limite do plano volta para a fila até a renovação; as outras esperam atrás dela", async () => {
    setScript({
      duda: [`!erro ${LIMIT}`, "depois do limite, para a ana", "depois do limite, para a bia"],
      ana: [ask("duda", "e o limite?"), "ana recebeu"],
      bia: [ask("duda", "e eu?"), "bia recebeu"],
    });
    const first = await t.neoterm.chat("ana", "pergunta à duda");
    const clock = new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit" }).format(RETRY);
    assert.match(
      first.text,
      new RegExp(`Na fila: duda não pôde responder agora porque o plano chegou ao limite\\. A pergunta volta para a fila dele e roda de novo depois da renovação \\(\\S+ ${clock}\\); a resposta chega nesta conversa e você vai ser acordado para continuar; não pergunte de novo\\. Se ela não sair da fila em 24 h, volta para você sem resposta\\.`),
    );
    const deferred = await consultOf("e o limite?");
    assert.equal(deferred?.status, "queued");
    assert.equal(deferred?.notBefore?.toISOString(), RETRY.toISOString());
    // Com a fila esperando a renovação, a próxima entra atrás, sem tentar.
    const second = await t.neoterm.chat("bia", "pergunta à duda");
    assert.match(second.text, /Na fila: duda já tem perguntas na fila, e a sua entrou atrás delas \(1 pergunta na frente da sua\)\./);
    const tries = () => fakeCalls().filter((call) => call.agent === "duda").length;
    const before = tries();
    await t.neoterm.consults.sweep();
    await pause(400);
    assert.equal(tries(), before, "antes da renovação, nada roda");
    // Passada a renovação, a varredura faz a fila andar, na ordem.
    offsetMs = AFTER_RENEWAL_MS;
    try {
      await t.neoterm.consults.sweep();
      await waitFor(async () => (await messagesOf("ana")).at(-1)?.text === "ana recebeu");
      await waitFor(async () => (await messagesOf("bia")).at(-1)?.text === "bia recebeu");
    } finally {
      offsetMs = 0;
    }
    const duda = (await messagesOf("duda")).map((message) => message.text);
    assert.equal(duda.filter((text) => text === "e o limite?").length, 1, "a pergunta fica uma vez só na conversa da duda");
    assert.ok(duda.indexOf("depois do limite, para a ana") < duda.indexOf("e eu?"));
    assert.match((await messagesOf("ana")).filter((message) => message.meta.delivery).at(-1)!.text, /duda respondeu:\n\ndepois do limite, para a ana$/);
    setScript({});
  });

  it("consultado pausado com a pergunta já na fila: ela continua na fila e vai quando ele volta", async () => {
    setScript({ caio: ["!dormir 1500\nocupado", "respondi depois da pausa"], ana: [ask("caio", "e se pausar?"), "ana recebeu"] });
    const { done: busy } = await keepBusy("caio");
    assert.match((await t.neoterm.chat("ana", "pergunta")).text, /Na fila: caio está ocupado agora/);
    assert.equal((await t.api("/agents/caio/pause", { body: {} })).status, 200);
    await busy;
    await pause(500);
    assert.ok(!fakeCalls().some((call) => call.agent === "caio" && call.prompt.includes("e se pausar?")), "pausado, ele não responde");
    assert.equal((await consultOf("e se pausar?"))?.status, "queued");
    assert.ok(!(await messagesOf("ana")).some((message) => message.meta.delivery && message.text.includes("e se pausar?")), "e nada é entregue");
    assert.ok(!(await messagesOf("caio")).some((message) => message.text === "e se pausar?"), "nem a pergunta entra na conversa dele");
    // A volta faz a fila andar na hora.
    await t.api("/agents/caio/resume", { body: {} });
    await waitFor(async () => (await messagesOf("ana")).at(-1)?.text === "ana recebeu");
    const delivered = (await messagesOf("ana")).find((message) => message.meta.delivery && message.text.includes("e se pausar?"))!;
    assert.equal(delivered.text, "ana perguntou a caio: e se pausar?\n\ncaio respondeu:\n\nrespondi depois da pausa");
    setScript({});
  });

  it("uma pergunta que fica 24 h na fila sem ir para o consultado volta para quem perguntou, dizendo que não foi entregue", async () => {
    await t.api("/agents/caio/pause", { body: {} });
    setScript({ bia: [ask("caio", "ainda vale?"), "bia soube"] });
    assert.match(
      (await t.neoterm.chat("bia", "pergunta ao caio")).text,
      /\[ask_agent\] Na fila: caio está pausado, e sua pergunta entrou na fila dele\. Ela vai para ele quando ele voltar; a resposta chega nesta conversa e você vai ser acordado para continuar; não pergunte de novo\. Se ela não sair da fila em 24 h, volta para você sem resposta\./,
    );
    // Com 23 h, ainda espera.
    offsetMs = 23 * HOURS;
    try {
      await t.neoterm.consults.sweep();
    } finally {
      offsetMs = 0;
    }
    assert.equal((await consultOf("ainda vale?"))?.status, "queued");
    // Com 25 h, sai da fila e volta para a bia.
    offsetMs = 25 * HOURS;
    try {
      await t.neoterm.consults.sweep();
      await waitFor(async () => (await messagesOf("bia")).at(-1)?.text === "bia soube");
    } finally {
      offsetMs = 0;
    }
    const row = await consultOf("ainda vale?");
    assert.deepEqual([row?.status, row?.delivery], ["expired", "done"]);
    const note = (await messagesOf("bia")).find((message) => message.meta.delivery && message.text.includes("ainda vale?"))!;
    assert.equal(note.meta.delivery?.title, "A consulta de bia a caio não foi entregue");
    assert.equal(note.text, "bia perguntou a caio: ainda vale?\n\nA pergunta ficou 24 h na fila de caio sem ser entregue (caio está pausado). Pergunte de novo se ainda precisar.");
    assert.match(lastCall("bia").prompt, /^\[Sua consulta a caio não foi entregue\]\n\nVocê perguntou: ainda vale\?\n\nA pergunta ficou 24 h/);
    // Quando ele volta, a pergunta vencida não vai para ele.
    await t.api("/agents/caio/resume", { body: {} });
    await pause(400);
    assert.ok(!fakeCalls().some((call) => call.agent === "caio" && call.prompt.includes("ainda vale?")));
    setScript({});
  });

  it("a que esperava a renovação do plano também vence em 24 h, sem o aviso de pausa", async () => {
    await makeAgent("lino", {});
    setScript({ lino: `!erro ${LIMIT}`, duda: [ask("lino", "e o prazo?"), "duda soube"] });
    assert.match((await t.neoterm.chat("duda", "pergunta ao lino")).text, /plano chegou ao limite/);
    offsetMs = 25 * HOURS;
    try {
      await t.neoterm.consults.sweep();
      await waitFor(async () => (await messagesOf("duda")).at(-1)?.text === "duda soube");
    } finally {
      offsetMs = 0;
    }
    assert.equal((await consultOf("e o prazo?"))?.status, "expired");
    const note = (await messagesOf("duda")).find((message) => message.meta.delivery && message.text.includes("e o prazo?"))!;
    assert.equal(note.text, "duda perguntou a lino: e o prazo?\n\nA pergunta ficou 24 h na fila de lino sem ser entregue. Pergunte de novo se ainda precisar.");
    assert.equal(fakeCalls().filter((call) => call.agent === "lino").length, 1, "só a tentativa que parou no limite");
    setScript({});
  });

  it("a que já começou a rodar não vence: passadas 24 h, ela segue até a resposta, que é entregue", async () => {
    await makeAgent("mara", {});
    await makeAgent("nilo", {});
    // O nilo demora mais que a espera da chamada (2,5 s): a pergunta segue rodando depois que ela volta.
    setScript({ nilo: "!dormir 4000\nresposta demorada", mara: [ask("nilo", "vai demorar?"), "mara leu"] });
    await t.neoterm.chat("mara", "pergunta ao nilo");
    assert.equal((await consultOf("vai demorar?"))?.status, "running");
    offsetMs = 25 * HOURS;
    try {
      await t.neoterm.consults.sweep();
    } finally {
      offsetMs = 0;
    }
    const during = await consultOf("vai demorar?");
    assert.deepEqual([during?.status, during?.delivery], ["running", "none"], "a varredura não a tocou");
    await waitFor(async () => (await messagesOf("mara")).at(-1)?.text === "mara leu", 15_000);
    const done = await consultOf("vai demorar?");
    assert.deepEqual([done?.status, done?.delivery], ["answered", "done"]);
    const note = (await messagesOf("mara")).find((message) => message.meta.delivery && message.text.includes("vai demorar?"))!;
    assert.equal(note.text, "mara perguntou a nilo: vai demorar?\n\nnilo respondeu:\n\nresposta demorada");
    setScript({});
  });

  it("consultado excluído enquanto a pergunta espera: quem perguntou recebe a falha", async () => {
    await makeAgent("zeca", {});
    setScript({ zeca: `!erro ${LIMIT}`, bia: [ask("zeca", "ainda está aí?"), "bia soube"] });
    assert.match((await t.neoterm.chat("bia", "pergunta ao zeca")).text, /plano chegou ao limite/);
    assert.equal((await t.api("/agents/zeca", { method: "DELETE", body: { confirm: true } })).status, 200);
    offsetMs = AFTER_RENEWAL_MS;
    try {
      await t.neoterm.consults.sweep();
      await waitFor(async () => (await messagesOf("bia")).at(-1)?.text === "bia soube");
    } finally {
      offsetMs = 0;
    }
    const delivered = (await messagesOf("bia")).find((message) => message.text.includes("ainda está aí?") && message.meta.delivery);
    assert.equal(delivered?.text, "bia perguntou a zeca: ainda está aí?\n\nErro: zeca foi excluído antes de responder");
    setScript({});
  });

  it("quem perguntou excluído enquanto a pergunta espera: ela é cancelada sem rodar", async () => {
    await makeAgent("eva", {});
    setScript({ caio: ["!dormir 1500\nocupado", "não devia rodar"], eva: ask("caio", "ainda precisa?") });
    const { done: busy } = await keepBusy("caio");
    assert.match((await t.neoterm.chat("eva", "pergunta")).text, /Na fila/);
    assert.equal((await t.api("/agents/eva", { method: "DELETE", body: { confirm: true } })).status, 200);
    await busy;
    await waitFor(async () => (await consultOf("ainda precisa?"))?.status === "cancelled");
    const row = await consultOf("ainda precisa?");
    assert.equal(row?.delivery, "done");
    await pause(300);
    assert.ok(!fakeCalls().some((call) => call.agent === "caio" && call.prompt.includes("ainda precisa?")));
    setScript({});
  });

  it("quem perguntou num grupo e saiu dele enquanto a pergunta espera: ela é cancelada sem rodar", async () => {
    await t.api("/groups", { body: { slug: "fila", folder: makeFolder("grupo-fila"), members: ["ana", "bia"] } });
    setScript({ caio: ["!dormir 1500\nocupado", "não devia rodar"], ana: ask("caio", "e no grupo?") });
    const { done: busy } = await keepBusy("caio");
    await t.api("/groups/fila/messages", { body: { text: "@ana pergunta ao caio" } });
    const groupText = async () => (await t.api<{ messages: Message[] }>("/groups/fila/messages")).body.messages.map((message) => message.text);
    await waitFor(async () => (await groupText()).some((text) => text.includes("Na fila: caio está ocupado agora")));
    assert.equal((await t.api("/groups/fila/members/ana", { method: "DELETE", body: {} })).status, 200);
    await busy;
    await waitFor(async () => (await consultOf("e no grupo?"))?.status === "cancelled");
    await pause(300);
    assert.ok(!fakeCalls().some((call) => call.agent === "caio" && call.prompt.includes("e no grupo?")));
    assert.ok(!(await groupText()).some((text) => text.includes("ana perguntou a caio")));
    setScript({});
  });

  it("o turno de consulta leva os avisos da conversa do consultado, que não se repetem depois", async () => {
    setScript({ caio: "!dormir 4000\nresposta para a bia pausada", bia: ask("caio", "e a nota?") });
    assert.match((await t.neoterm.chat("bia", "pergunta ao caio")).text, /Resposta a caminho/);
    await t.api("/agents/bia/pause", { body: {} });
    await waitFor(async () => (await messagesOf("bia")).some((message) => message.text.includes("resposta para a bia pausada")), 10_000);
    await t.api("/agents/bia/resume", { body: {} });
    // A primeira coisa que a bia faz ao voltar é responder a uma consulta da ana.
    setScript({ bia: "o caio já respondeu", ana: ask("bia", "o caio respondeu?") });
    const answer = await t.neoterm.chat("ana", "pergunta à bia");
    assert.match(answer.text, /bia respondeu:\n\no caio já respondeu/);
    assert.match(
      lastCall("bia").prompt,
      /^\[Avisos do neoterm desde a sua última resposta\]\n- bia perguntou a caio: e a nota\?\n\ncaio respondeu:\n\nresposta para a bia pausada\n\nana, outro agente do neoterm, te consulta/,
    );
    setScript({ bia: "ok" });
    await t.neoterm.chat("bia", "e agora?");
    assert.doesNotMatch(lastCall("bia").prompt, /Avisos do neoterm/);
    setScript({});
  });

  it("a ferramenta e o prompt dos agentes dizem que, com o outro ocupado ou pausado, a pergunta entra na fila, com prazo", async () => {
    const tool = neotermTools({ db: t.db, bus: t.neoterm.core.bus, ask: async () => ({ status: "answered", text: "" }) }).find((entry) => entry.name === "ask_agent");
    assert.match(tool!.description, /Se ele estiver ocupado ou pausado, a pergunta entra na fila dele e a chamada volta na hora/);
    assert.match(tool!.description, /não pergunte de novo\. Uma pergunta que não sai da fila em 24 h volta para você sem resposta\./);
    assert.doesNotMatch(tool!.description, /Recusa se ele estiver pausado/);
    assert.match(lastCall("ana").system, /ask_agent: .*Se ele estiver ocupado ou pausado, a pergunta entra na fila dele \(e volta para você se não sair em 24 h\)/);
  });

  it("a migration só cria a tabela da fila e os índices dela", () => {
    const migration = readFileSync(new URL("../drizzle/0001_fila_de_consultas.sql", import.meta.url), "utf8");
    const statements = migration.split("--> statement-breakpoint").map((statement) => statement.trim()).filter(Boolean);
    assert.ok(statements.length > 0);
    for (const statement of statements) {
      assert.match(statement, /^CREATE (TABLE `consults`|INDEX `consults_\w+` ON `consults`|UNIQUE INDEX `consults_\w+` ON `consults`)/, statement);
    }
  });
});

describe("a fila depois de um reinício do motor", () => {
  it("roda o que estava na fila, entrega o que faltava, e avisa da consulta interrompida sem rodá-la de novo", async () => {
    for (const slug of ["gil", "hugo", "ivo", "jade", "kim"]) await makeAgent(slug, {});
    const row = async (slug: string) => ensureAgentRow(t.db, slug);
    const consult = async (from: string, to: string, question: string, extra: Partial<typeof consults.$inferInsert>) => {
      const asker = await row(from);
      const target = await row(to);
      await t.db.insert(consults).values({
        fromAgentId: asker.id,
        fromSlug: from,
        toAgentId: target.id,
        toSlug: to,
        conversationId: (await mainConversation(t.db, asker.id)).id,
        question,
        questionHash: questionHash(question),
        ...extra,
      });
    };
    // O que o motor anterior deixou no banco quando parou.
    await consult("gil", "kim", "estava na fila?", {});
    await consult("hugo", "kim", "respondida antes?", { status: "answered", answer: "resposta guardada", delivery: "owed" });
    await consult("ivo", "kim", "interrompida com aviso?", { status: "running" });
    await consult("jade", "kim", "interrompida na chamada?", { status: "running", awaiting: true });
    await consult("jade", "kim", "na fila com a chamada esperando?", { awaiting: true });
    setScript({ kim: "respondi depois do reinício", gil: "gil recebeu", hugo: "hugo recebeu", ivo: "ivo soube", jade: "jade não devia rodar" });

    // Um motor novo sobre o mesmo banco, como depois de um restart.
    const restarted = await startNeoterm({ askWaitMs: 2500 });
    try {
      await restarted.neoterm.consults.recover();
      await waitFor(async () => (await messagesOf("gil")).at(-1)?.text === "gil recebeu");
      await waitFor(async () => (await messagesOf("hugo")).at(-1)?.text === "hugo recebeu");
      await waitFor(async () => (await messagesOf("ivo")).at(-1)?.text === "ivo soube");
    } finally {
      await restarted.close();
    }
    assert.equal((await consultOf("estava na fila?"))?.status, "answered");
    assert.match((await messagesOf("gil")).find((message) => message.meta.delivery)!.text, /kim respondeu:\n\nrespondi depois do reinício$/);
    assert.equal((await messagesOf("hugo")).find((message) => message.meta.delivery)?.text, "hugo perguntou a kim: respondida antes?\n\nkim respondeu:\n\nresposta guardada");
    const interrupted = (await messagesOf("ivo")).find((message) => message.meta.delivery);
    assert.equal(interrupted?.meta.delivery?.title, "A consulta de ivo a kim foi interrompida");
    assert.equal(
      interrupted?.text,
      "ivo perguntou a kim: interrompida com aviso?\n\nO neoterm reiniciou enquanto kim respondia, e a resposta se perdeu. Pergunte de novo se ainda precisar.",
    );
    assert.match(lastCall("ivo").prompt, /^\[Sua consulta a kim foi interrompida\]/);
    // Quem esperava na chamada parou junto com o motor: nada a entregar, e nada roda de novo.
    assert.deepEqual(
      [(await consultOf("interrompida na chamada?"))?.status, (await consultOf("interrompida na chamada?"))?.delivery],
      ["interrupted", "done"],
    );
    assert.deepEqual(
      [(await consultOf("na fila com a chamada esperando?"))?.status, (await consultOf("na fila com a chamada esperando?"))?.delivery],
      ["cancelled", "done"],
    );
    assert.ok(!(await messagesOf("jade")).some((message) => message.meta.delivery));
    assert.ok(!fakeCalls().some((call) => call.agent === "kim" && call.prompt.includes("na fila com a chamada esperando?")));
    assert.ok(!fakeCalls().some((call) => call.agent === "kim" && /interrompida/.test(call.prompt)), "as interrompidas não rodam de novo");
    for (const question of ["estava na fila?", "respondida antes?", "interrompida com aviso?"]) {
      assert.equal((await consultOf(question))?.delivery, "done", question);
    }
    setScript({});
  });
});
