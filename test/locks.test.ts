import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { fakeCalls, makeAgent, makeFolder, setScript, startNeoterm, type TestNeoterm, waitFor } from "./harness.ts";

const { scheduleFollowup } = await import("../src/routines/followups.ts");
const { getGroup } = await import("../src/groups/store.ts");
const { findAgentRow, mainConversation } = await import("../src/store/conversations.ts");
const { followups } = await import("../src/db/schema.ts");
const { eq } = await import("drizzle-orm");

let t: TestNeoterm;
before(async () => {
  t = await startNeoterm({ askWaitMs: 2500 });
  for (const slug of ["rita", "beto", "cora"]) await makeAgent(slug, {});
  await t.api("/groups", { body: { slug: "obra", folder: makeFolder("grupo-obra"), members: ["rita", "beto", "cora"] } });
});
after(() => t.close());

type Message = { author: string; agent: string | null; text: string; createdAt: string };
const groupMessages = async () => (await t.api<{ messages: Message[] }>("/groups/obra/messages?limit=200")).body.messages;
const directMessages = async (slug: string) => (await t.api<{ messages: Message[] }>(`/agents/${slug}/messages`)).body.messages;
const ask = (to: string, question: string) => `!mcp ask_agent ${JSON.stringify({ agent: to, question })}`;

async function settle() {
  await waitFor(async () => !(await t.neoterm.state()).groups.find((group) => group.slug === "obra")?.busy, 20_000);
}

describe("retorno agendado num grupo", () => {
  it("o turno de grupo recebe o motivo e o que fazer", async () => {
    setScript({});
    const group = await getGroup(t.db, "obra");
    const rita = await findAgentRow(t.db, "rita");
    const followup = await scheduleFollowup(t.db, {
      agentId: rita!.id,
      conversationId: group.conversationId,
      minutes: 5,
      reason: "conferir o deploy",
      instruction: "rodar o teste de fumaça e dizer o resultado",
    });
    const start = fakeCalls().length;
    await t.neoterm.routines.fireFollowup(followup);
    const call = fakeCalls().slice(start).find((entry) => entry.agent === "rita");
    assert.ok(call, "a rita deveria ter um turno no grupo");
    assert.match(call.prompt, /Motivo: conferir o deploy\nO que fazer: rodar o teste de fumaça e dizer o resultado\n/);
    assert.equal((await groupMessages()).at(-1)?.agent, "rita");
  });

  it("na conversa direta, um retorno que esperava a vez não roda se o agente foi pausado nesse meio-tempo", async () => {
    setScript({ rita: "!dormir 1500\nocupada" });
    const busy = t.neoterm.chat("rita", "trabalha um pouco");
    await waitFor(() => t.neoterm.core.engine.running.includes("rita"));
    const rita = await findAgentRow(t.db, "rita");
    const conversation = await mainConversation(t.db, rita!.id);
    const followup = await scheduleFollowup(t.db, { agentId: rita!.id, conversationId: conversation.id, minutes: 5, reason: "voltar depois" });
    const fired = t.neoterm.routines.fireFollowup(followup);
    assert.equal((await t.api("/agents/rita/pause", { body: {} })).status, 200);
    await busy;
    assert.equal(await fired, undefined);
    const [row] = await t.db.select().from(followups).where(eq(followups.id, followup.id));
    assert.equal(row?.status, "skipped");
    assert.ok(!fakeCalls().some((call) => call.agent === "rita" && call.prompt.includes("voltar depois")));
    await t.api("/agents/rita/resume", { body: {} });
    setScript({});
  });
});

describe("um turno de grupo não segura uma vez esperando a outra", () => {
  it("um turno de grupo para quem está ocupado não segura o grupo", async () => {
    setScript({ beto: ["!dormir 3000\nterminei a conversa direta", "beto no grupo"], cora: "cora no grupo" });
    const direct = t.neoterm.chat("beto", "uma tarefa longa");
    await waitFor(() => t.neoterm.core.engine.running.includes("beto"));
    await t.api("/groups/obra/messages", { body: { text: "@beto e @cora, vejam isso" } });
    // A cora responde enquanto o beto ainda está na conversa direta.
    const cora = await waitFor(async () => (await groupMessages()).find((message) => message.text === "cora no grupo"), 2500);
    assert.ok(t.neoterm.core.engine.running.includes("beto"), "o beto ainda deveria estar na conversa direta");
    await direct;
    const betoDirect = (await directMessages("beto")).find((message) => message.text === "terminei a conversa direta");
    assert.ok(betoDirect && cora.createdAt < betoDirect.createdAt);
    // E o beto responde no grupo depois, quando fica livre.
    const betoGroup = await waitFor(async () => (await groupMessages()).find((message) => message.text === "beto no grupo"));
    assert.ok(betoDirect.createdAt < betoGroup.createdAt);
    await settle();
    setScript({});
  });

  it("chamado duas vezes antes de falar, responde uma vez, mesmo com outro passando na frente", async () => {
    // A pessoa chama a cora e o beto; a cora chama a rita e o beto de novo. O beto fala antes da rita
    // e já lê as duas chamadas; a segunda chamada dele espera a vez depois da rita e não responde.
    setScript({ cora: "@rita e @beto, confiram", beto: ["beto conferiu", "beto de novo"], rita: "feito" });
    const before = (await groupMessages()).length;
    await t.api("/groups/obra/messages", { body: { text: "@cora e @beto, vejam a fundação" } });
    await waitFor(async () => (await groupMessages()).some((message) => message.text === "feito"));
    await settle();
    const after = (await groupMessages()).slice(before);
    assert.deepEqual(
      after.map((message) => (message.author === "person" ? "você" : message.agent)),
      ["você", "cora", "beto", "rita"],
    );
    setScript({});
  });

  it("quem só espera a vez num grupo ocupado continua livre: a conversa direta responde na hora", async () => {
    setScript({ beto: "!dormir 3000\nbeto falou no grupo", cora: ["cora direto", "cora no grupo"] });
    await t.api("/groups/obra/messages", { body: { text: "@beto e @cora, vejam a laje" } });
    await waitFor(() => t.neoterm.core.engine.running.includes("beto"));
    const started = Date.now();
    const direct = await t.neoterm.chat("cora", "rápido?");
    assert.equal(direct.text, "cora direto");
    assert.ok(Date.now() - started < 2000, "a conversa direta não esperou o grupo");
    assert.ok(t.neoterm.core.engine.running.includes("beto"), "o beto ainda falava no grupo");
    // E a cora fala no grupo depois do beto.
    await waitFor(async () => (await groupMessages()).at(-1)?.text === "cora no grupo");
    const tail = (await groupMessages()).slice(-2).map((message) => message.text);
    assert.deepEqual(tail, ["beto falou no grupo", "cora no grupo"]);
    await settle();
    setScript({});
  });

  it("quem pega outro trabalho enquanto espera a vez do grupo larga a vez, e os outros falam", async () => {
    // A rita segura o grupo; o beto e a cora esperam a vez. Nesse meio-tempo, o beto começa uma
    // conversa direta: quando a vez do grupo chega a ele, ele está ocupado, larga a vez, e a cora
    // fala sem esperar a conversa direta dele acabar.
    setScript({ rita: "!dormir 1500\nrita olhou", beto: ["!dormir 3500\nbeto na direta", "beto no grupo"], cora: "cora no grupo" });
    const before = (await groupMessages()).length;
    await t.api("/groups/obra/messages", { body: { text: "@rita, @beto e @cora, vejam as janelas" } });
    await waitFor(() => t.neoterm.core.engine.running.includes("rita"));
    const direct = t.neoterm.chat("beto", "uma tarefa longa");
    await waitFor(() => t.neoterm.core.engine.running.includes("beto"));
    const cora = await waitFor(async () => (await groupMessages()).find((message) => message.text === "cora no grupo"), 6000);
    assert.ok(t.neoterm.core.engine.running.includes("beto"), "o beto ainda estava na conversa direta");
    await direct;
    const betoDirect = (await directMessages("beto")).find((message) => message.text === "beto na direta");
    assert.ok(betoDirect && cora.createdAt < betoDirect.createdAt);
    await waitFor(async () => (await groupMessages()).at(-1)?.text === "beto no grupo");
    await settle();
    assert.deepEqual(
      (await groupMessages()).slice(before).map((message) => (message.author === "person" ? "você" : message.agent)),
      ["você", "rita", "cora", "beto"],
    );
    setScript({});
  });

  it("ask_agent para quem só espera a vez do grupo é respondido, e tudo termina", async () => {
    // A rita fala primeiro e segura o grupo; o beto, chamado junto, espera a vez no grupo sem
    // segurar a dele: responde à consulta da rita e depois fala no grupo.
    setScript({ rita: ask("beto", "pode ver o deploy?"), beto: ["deploy ok", "beto viu no grupo"] });
    await t.api("/groups/obra/messages", { body: { text: "@rita e @beto, vejam o deploy" } });
    const rita = await waitFor(async () => (await groupMessages()).find((message) => message.agent === "rita" && message.text.includes("beto respondeu:\n\ndeploy ok")));
    const beto = await waitFor(async () => (await groupMessages()).find((message) => message.text === "beto viu no grupo"));
    assert.ok(rita.createdAt < beto.createdAt);
    await settle();
    setScript({});
  });

  it("ask_agent para quem está ocupado em outro lugar volta na hora com a pergunta na fila; a resposta chega no grupo", async () => {
    setScript({ beto: ["!dormir 2000\nterminei", "tenho um minuto"], rita: [ask("beto", "tem um minuto?"), "rita leu a resposta"] });
    const busy = t.neoterm.chat("beto", "trabalha um pouco");
    await waitFor(() => t.neoterm.core.engine.running.includes("beto"));
    const started = Date.now();
    await t.api("/groups/obra/messages", { body: { text: "@rita pergunta ao beto" } });
    await waitFor(async () => (await groupMessages()).find((message) => message.agent === "rita" && message.text.includes("Na fila: beto está ocupado agora")));
    assert.ok(Date.now() - started < 1800, "voltou sem esperar o turno do beto");
    await busy;
    // Livre, o beto responde; a nota entra no grupo e a rita é acordada lá.
    await waitFor(async () => (await groupMessages()).at(-1)?.text === "rita leu a resposta");
    const tail = (await groupMessages()).slice(-2);
    assert.equal(tail[0]?.author, "system");
    assert.equal(tail[0]?.text, "rita perguntou a beto: tem um minuto?\n\nbeto respondeu:\n\ntenho um minuto");
    await settle();
    setScript({});
  });

  it("uma chamada que chega com o turno dele já em andamento gera outro turno", async () => {
    setScript({ beto: ["!dormir 1500\nprimeira resposta", "segunda resposta"] });
    const before = (await groupMessages()).length;
    await t.api("/groups/obra/messages", { body: { text: "@beto um" } });
    await waitFor(() => t.neoterm.core.engine.running.includes("beto"));
    await t.api("/groups/obra/messages", { body: { text: "@beto dois" } });
    await waitFor(async () => (await groupMessages()).at(-1)?.text === "segunda resposta");
    await settle();
    assert.deepEqual(
      (await groupMessages()).slice(before).map((message) => message.text),
      ["@beto um", "@beto dois", "primeira resposta", "segunda resposta"],
    );
    setScript({});
  });
});
