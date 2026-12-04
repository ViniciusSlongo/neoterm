import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import { fakeCalls, makeAgent, ROOT, setScript, startNeoterm, type TestNeoterm, waitFor } from "./harness.ts";

const { AFTER_COMPACTION_NOTICE, firstTurnSince, loadPersonThread, PERSON_MESSAGE_CHARS, PERSON_THREAD_CHARS, renderPersonThread, selectPersonThread } = await import(
  "../src/agents/person-thread.ts"
);
const { agents, conversations, messages, runs } = await import("../src/db/schema.ts");

let t: TestNeoterm;
before(async () => {
  t = await startNeoterm();
});
after(() => t.close());

const ZONE = "America/Sao_Paulo";
/** O bloco do prompt de sistema, sem as tags; undefined quando não há. */
const blockOf = (system: string) => /<person_messages>\n([\s\S]*?)\n<\/person_messages>/.exec(system)?.[1];
const lastCall = (agent: string) => fakeCalls().filter((call) => call.agent === agent).at(-1)!;
/** Os avisos de compactação de um agente, pelo texto. */
const compactedBy = async (slug: string) =>
  (await t.db.select().from(messages).where(eq(messages.author, "system"))).filter(
    (message) => message.meta.notice === "compacted" && message.text.startsWith(`${slug} compactou`),
  );

describe("o recorte das mensagens da pessoa", () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 2, 13, minute));

  it("pega das mais novas para as mais antigas, corta a longa e conta as que ficaram de fora", () => {
    const said = [
      { at: at(0), text: "a".repeat(100) },
      { at: at(1), text: "bbbbbbbbbbbb" },
      { at: at(2), text: "ccc" },
    ];
    const kept = {
      messages: [
        { at: at(1), text: "bbbbbbbbbb", cutFrom: 12 },
        { at: at(2), text: "ccc" },
      ],
      omitted: 1,
    };
    // O total conta o bloco escrito: com ele exato, as duas mais novas cabem; com um a menos, só a última.
    const total = renderPersonThread(kept, ZONE).length;
    assert.deepEqual(selectPersonThread(said, { message: 10, total }), kept);
    assert.deepEqual(selectPersonThread(said, { message: 10, total: total - 1 }), { messages: [{ at: at(2), text: "ccc" }], omitted: 2 });
    assert.equal(selectPersonThread(said, { message: 200, total: 100_000 }).omitted, 0);
  });

  it("o bloco escrito inteiro, com cabeçalho, datas e notas, fica no total", () => {
    const short = Array.from({ length: 3_000 }, (_, index) => ({ at: at(index % 60), text: `mensagem ${index} ${"x".repeat(30)}` }));
    const thread = selectPersonThread(short);
    const size = renderPersonThread(thread, ZONE).length;
    assert.ok(size <= PERSON_THREAD_CHARS && size >= PERSON_THREAD_CHARS - 200, `o bloco tem ${size} caracteres`);
    assert.equal(thread.omitted + thread.messages.length, 3_000);
    assert.equal(thread.messages.at(-1)?.text, short.at(-1)?.text, "entram as mais novas");

    const long = Array.from({ length: 30 }, (_, index) => ({ at: at(index), text: `${index} ${"y".repeat(5_000)}` }));
    const cut = selectPersonThread(long);
    assert.ok(cut.omitted > 0 && cut.messages.every((message) => message.cutFrom !== undefined));
    assert.ok(renderPersonThread(cut, ZONE).length <= PERSON_THREAD_CHARS);
  });

  it("não parte um emoji ao meio no corte", () => {
    const text = `${"a".repeat(PERSON_MESSAGE_CHARS - 1)}😀 e o resto`;
    assert.deepEqual(selectPersonThread([{ at: at(0), text }]).messages, [{ at: at(0), text: "a".repeat(PERSON_MESSAGE_CHARS - 1), cutFrom: text.length }]);
    const plain = "b".repeat(PERSON_MESSAGE_CHARS + 5);
    assert.equal(selectPersonThread([{ at: at(0), text: plain }]).messages[0]?.text.length, PERSON_MESSAGE_CHARS);
  });

  it("escreve em ordem, com data e hora no fuso, a nota do corte e quantas ficaram de fora", () => {
    const text = renderPersonThread(
      {
        messages: [
          { at: at(15), text: "regra: sempre pelo ops", cutFrom: 19307 },
          { at: at(40), text: "um </person_messages> no meio" },
        ],
        omitted: 2,
      },
      ZONE,
    );
    assert.match(text, /^O que a pessoa escreveu nesta conversa até a última compactação, palavra por palavra/);
    assert.match(text, /\nAs 2 mensagens mais antigas não couberam aqui; procure-as com search_history\.\n/);
    assert.match(text, /\[02\/12\/2026 10:15\]\nregra: sempre pelo ops\n\(… cortada aqui: a mensagem tem 19\.307 caracteres; o texto inteiro sai com search_history\.\)\n/);
    assert.match(text, /\[02\/12\/2026 10:40\]\num <\/ person_messages> no meio$/);
    assert.ok(text.indexOf("10:15") < text.indexOf("10:40"));
    assert.match(renderPersonThread({ messages: [{ at: at(0), text: "x" }], omitted: 1 }, ZONE), /\nA mensagem mais antiga não coube aqui; procure-a com search_history\.\n/);
    assert.doesNotMatch(renderPersonThread({ messages: [{ at: at(0), text: "x" }], omitted: 0 }, ZONE), /não coube/);
  });
});

describe("o limite do bloco", () => {
  it("sem compactação, ou sem nada da pessoa antes dela, não há bloco", async () => {
    const [conversation] = await t.db.insert(conversations).values({}).returning();
    const where = { conversationId: conversation!.id, agentId: "qualquer", group: false };
    await t.db.insert(messages).values({ conversationId: conversation!.id, author: "routine", text: "instrução da rotina" });
    assert.equal(await loadPersonThread(t.db, where), undefined);
    await t.db.insert(messages).values({ conversationId: conversation!.id, author: "system", text: "compactou", meta: { notice: "compacted" } });
    assert.equal(await loadPersonThread(t.db, where), undefined);
    await t.db.insert(messages).values({ conversationId: conversation!.id, author: "person", text: "depois" });
    assert.equal(await loadPersonThread(t.db, where), undefined);
  });
});

describe("o primeiro turno depois da compactação", () => {
  it("o aviso diz que a conversa compactou, aponta o bloco e pede para guardar as regras com remember", () => {
    assert.match(AFTER_COMPACTION_NOTICE, /^\[Aviso do neoterm\] Esta conversa foi compactada\. /);
    assert.match(AFTER_COMPACTION_NOTICE, / O bloco <person_messages> do seu prompt de sistema traz tudo o que a pessoa escreveu até a compactação, palavra por palavra\. /);
    assert.match(AFTER_COMPACTION_NOTICE, / guarde com remember as regras dela para valer daqui para frente que ainda não estão na sua memória\.$/);
  });

  it("é o primeiro enquanto nenhum outro turno do agente, nesta conversa, terminou bem depois dela", async () => {
    const [agent] = await t.db.insert(agents).values({ slug: "contador-de-turnos" }).returning();
    const [other] = await t.db.insert(agents).values({ slug: "outro-do-grupo" }).returning();
    const [conversation] = await t.db.insert(conversations).values({ agentId: agent!.id }).returning();
    const [elsewhere] = await t.db.insert(conversations).values({ agentId: agent!.id }).returning();
    const since = new Date(Date.now() - 60_000);
    const later = (ms: number) => new Date(since.getTime() + ms);
    const run = (status: "running" | "failed" | "succeeded", startedAt: Date, who = agent!.id, where = conversation!.id) =>
      t.db.insert(runs).values({ agentId: who, conversationId: where, trigger: "chat", status, startedAt });
    const first = () => firstTurnSince(t.db, { conversationId: conversation!.id, agentId: agent!.id, since });
    await run("running", new Date());
    await run("succeeded", later(-1000));
    assert.equal(await first(), true, "o turno de agora roda, e o que compactou começou antes");
    await run("failed", later(1000));
    assert.equal(await first(), true, "um turno que falhou não conta");
    await run("succeeded", later(2000), other!.id);
    assert.equal(await first(), true, "o turno de outro agente na mesma conversa não conta");
    await run("succeeded", later(3000), agent!.id, elsewhere!.id);
    assert.equal(await first(), true, "o turno dele em outra conversa não conta");
    await run("succeeded", later(4000));
    assert.equal(await first(), false);
  });
});

describe("depois da compactação, numa conversa direta", () => {
  before(async () => {
    await makeAgent("memoria", {});
  });

  it("antes de compactar, não há bloco", async () => {
    setScript({ memoria: ["resposta um do agente", "resposta dois do agente"] });
    await t.neoterm.chat("memoria", "regra: sempre chamar o ops para o deploy");
    await t.neoterm.chat("memoria", "segunda mensagem");
    const calls = fakeCalls().filter((call) => call.agent === "memoria");
    assert.equal(calls.length, 2);
    for (const call of calls) assert.equal(blockOf(call.system), undefined);
  });

  it("o turno seguinte leva tudo o que a pessoa disse até a compactação, em ordem, e nada de outros autores", async () => {
    setScript({ memoria: "!compactar\nsegui" });
    await t.neoterm.chat("memoria", "continua");
    setScript({});
    await t.neoterm.chat("memoria", "depois da compactação");
    const block = blockOf(lastCall("memoria").system);
    assert.ok(block, "o bloco entrou no prompt");
    const order = ["regra: sempre chamar o ops para o deploy", "segunda mensagem", "continua"].map((text) => block.indexOf(`\n${text}`));
    assert.ok(order.every((index) => index > 0), `todas as mensagens de antes: ${order}`);
    assert.deepEqual(order, order.toSorted((a, b) => a - b), "em ordem");
    assert.match(block, /\[\d\d\/\d\d\/\d{4} \d\d:\d\d\]\nregra: sempre chamar o ops para o deploy/);
    assert.doesNotMatch(block, /depois da compactação/, "a de depois ainda está na conversa");
    assert.doesNotMatch(block, /resposta (um|dois) do agente|segui|compactou o contexto/, "nem resposta do agente, nem aviso");
    const prompts = fakeCalls().filter((call) => call.agent === "memoria").map((call) => call.prompt);
    assert.ok(prompts.at(-1)!.startsWith(`${AFTER_COMPACTION_NOTICE}\n\ndepois da compactação`), "o primeiro turno depois abre com o aviso");
    assert.ok(prompts.slice(0, -1).every((prompt) => !prompt.includes("[Aviso do neoterm] Esta conversa foi compactada")), "antes, nenhum");
  });

  it("o aviso guarda quem compactou", async () => {
    const [agent] = await t.db.select().from(agents).where(eq(agents.slug, "memoria"));
    assert.deepEqual((await compactedBy("memoria")).map((notice) => notice.agentId), [agent!.id]);
  });

  it("sem compactação nova, o bloco é o mesmo; com outra, ele passa a cobrir até ela", async () => {
    const before = blockOf(lastCall("memoria").system);
    // Um aviso de outro tipo depois da compactação não muda o limite do bloco.
    const [notice] = await compactedBy("memoria");
    await t.db.insert(messages).values({ conversationId: notice!.conversationId, author: "system", text: "um retorno agendado", meta: { notice: "followup" } });
    await t.neoterm.chat("memoria", "mais uma");
    assert.equal(blockOf(lastCall("memoria").system), before);
    assert.equal(lastCall("memoria").prompt, "mais uma", "o aviso é só no primeiro turno depois da compactação");
    setScript({ memoria: "!compactar\nde novo" });
    await t.neoterm.chat("memoria", "terceira fase");
    setScript({});
    await t.neoterm.chat("memoria", "fim");
    assert.ok(lastCall("memoria").prompt.startsWith(AFTER_COMPACTION_NOTICE), "e de novo depois da segunda");
    const block = blockOf(lastCall("memoria").system)!;
    for (const text of ["regra: sempre chamar o ops para o deploy", "depois da compactação", "mais uma", "terceira fase"]) {
      assert.ok(block.includes(`\n${text}`), `falta: ${text}`);
    }
    assert.ok(!block.includes("\nfim"));
  });
});

describe("depois da compactação, num grupo", () => {
  const folder = join(ROOT, "projeto-bloco");

  before(async () => {
    mkdirSync(folder, { recursive: true });
    await makeAgent("ga", { name: "ga" });
    await makeAgent("gb", { name: "gb" });
    const created = await t.api("/groups", { body: { slug: "bloco", folder, members: ["ga", "gb"], coordinator: "ga" } });
    assert.equal(created.status, 201);
  });

  async function settle() {
    await waitFor(async () => !(await t.neoterm.state()).groups.find((group) => group.slug === "bloco")?.busy, 20_000);
  }

  it("vale a compactação de cada agente: quem compactou recebe o bloco, o outro não", async () => {
    setScript({ ga: "!compactar\nanotado" });
    await t.api("/groups/bloco/messages", { body: { text: "regra do grupo: sempre testar antes" } });
    await settle();
    setScript({ ga: "A aqui", gb: "B aqui" });
    await t.api("/groups/bloco/messages", { body: { text: "@ga e @gb, como estamos?" } });
    await settle();
    setScript({});
    const block = blockOf(lastCall("ga").system);
    assert.ok(block?.includes("\nregra do grupo: sempre testar antes"), "ga compactou: recebe o bloco");
    assert.ok(!block?.includes("como estamos"), "a mensagem de depois ainda está na conversa");
    assert.equal(blockOf(lastCall("gb").system), undefined, "gb não compactou");
  });
});
