import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { fakeCalls, makeAgent, makeFolder, setScript, startNeoterm, type TestNeoterm, waitFor } from "./harness.ts";

const { scheduleFollowup } = await import("../src/routines/followups.ts");
const { getGroup } = await import("../src/groups/store.ts");
const { findAgentRow } = await import("../src/store/conversations.ts");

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
});

describe("a vez do agente antes da do grupo", () => {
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
    // A pessoa chama a cora e o beto; a cora chama o beto de novo; o beto chama a rita, que entra no
    // grupo antes da segunda chamada do beto. O beto já leu as duas chamadas no primeiro turno.
    setScript({ cora: "@beto confere", beto: ["@rita contigo", "beto de novo"], rita: "feito" });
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

  it("ask_agent para quem tem turno de grupo esperando recusa na hora, e tudo termina", async () => {
    // A rita fala primeiro e segura o grupo; o beto, chamado junto, espera a vez no grupo.
    setScript({ rita: ask("beto", "pode ver o deploy?"), beto: "beto viu no grupo" });
    const posted = Date.now();
    await t.api("/groups/obra/messages", { body: { text: "@rita e @beto, vejam o deploy" } });
    const rita = await waitFor(async () => (await groupMessages()).find((message) => message.agent === "rita" && message.text.includes("beto está ocupado agora")));
    assert.ok(Date.now() - posted < 2500, "recusou sem esperar a espera do ask_agent");
    const beto = await waitFor(async () => (await groupMessages()).find((message) => message.text === "beto viu no grupo"));
    assert.ok(rita.createdAt < beto.createdAt);
    await settle();
    setScript({});
  });
});
