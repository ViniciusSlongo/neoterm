import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import { fakeCalls, makeAgent, ROOT, setScript, startNeoterm, type TestNeoterm, waitFor } from "./harness.ts";

const { HISTORY_MESSAGE_CHARS, readHistoryMessage, searchHistory } = await import("../src/agents/history.ts");
const { conversations, messages } = await import("../src/db/schema.ts");
const { ensureAgentRow, mainConversation } = await import("../src/store/conversations.ts");

/*
 * A busca no histórico (search_history): depois de uma compactação, o agente recupera palavra por
 * palavra o que o resumo cortou, só na conversa do turno.
 */

let t: TestNeoterm;
before(async () => {
  t = await startNeoterm();
});
after(() => t.close());

const ZONE = "America/Sao_Paulo";
/** 02/12/2026, 10:00 em São Paulo, mais tantos minutos. */
const at = (minute: number) => new Date(Date.UTC(2026, 11, 2, 13, minute));
const short = (id: string) => id.slice(0, 8);

type Seed = { author: "person" | "agent" | "system" | "routine"; text: string; minute: number; agentId?: string; id?: string };
async function seed(conversationId: string, rows: Seed[]) {
  return t.db
    .insert(messages)
    .values(rows.map((row) => ({ conversationId, author: row.author, text: row.text, createdAt: at(row.minute), agentId: row.agentId ?? null, ...(row.id ? { id: row.id } : {}) })))
    .returning();
}
const newConversation = async () => (await t.db.insert(conversations).values({}).returning())[0]!.id;

describe("a busca", () => {
  let here: string;
  let there: string;
  let rows: Awaited<ReturnType<typeof seed>>;

  before(async () => {
    const agent = await ensureAgentRow(t.db, "hist");
    here = await newConversation();
    there = await newConversation();
    rows = await seed(here, [
      { author: "person", text: "A Decisão: o prazo é sexta", minute: 0 },
      { author: "agent", text: "Anotei a decisao do prazo", minute: 1, agentId: agent.id },
      { author: "system", text: "Aviso: a decisão do prazo foi para a memória", minute: 2 },
      { author: "routine", text: "rotina: lembrar da decisão", minute: 3 },
      { author: "person", text: "prazo do relatório: segunda", minute: 4 },
    ]);
    await seed(there, [{ author: "person", text: "decisão do prazo secreta, de outra conversa", minute: 5 }]);
  });

  it("acha as mensagens com todas as palavras, sem ligar para maiúscula nem acento, em ordem", async () => {
    const [decision, noted, notice] = rows;
    assert.equal(
      await searchHistory(t.db, here, { query: "DECISAO prazo" }, ZONE),
      [
        'Achei 3 mensagens com "DECISAO prazo", em ordem:',
        `[${short(decision!.id)}] 02/12/2026 10:00 · pessoa: A Decisão: o prazo é sexta`,
        `[${short(noted!.id)}] 02/12/2026 10:01 · hist: Anotei a decisao do prazo`,
        `[${short(notice!.id)}] 02/12/2026 10:02 · neoterm: Aviso: a decisão do prazo foi para a memória`,
        "Para ler uma inteira, chame search_history com o id.",
      ].join("\n"),
    );
    // O acento na busca também não conta, e a rotina aparece como rotina.
    const routine = await searchHistory(t.db, here, { query: "lembrar decisão" }, ZONE);
    assert.match(routine, /^Achei 1 mensagem com "lembrar decisão", em ordem:\n\[\w{8}\] 02\/12\/2026 10:03 · rotina: rotina: lembrar da decisão\n/);
  });

  it("filtra pelo autor", async () => {
    const only = async (author: "pessoa" | "agente" | "neoterm") => {
      const found = await searchHistory(t.db, here, { query: "prazo", author }, ZONE);
      return found.split("\n").slice(1, -1).map((line) => line.replace(/^\[\w{8}\] \S+ \S+ · /, ""));
    };
    assert.deepEqual(await only("pessoa"), ["pessoa: A Decisão: o prazo é sexta", "pessoa: prazo do relatório: segunda"]);
    assert.deepEqual(await only("agente"), ["hist: Anotei a decisao do prazo"]);
    assert.deepEqual(await only("neoterm"), ["neoterm: Aviso: a decisão do prazo foi para a memória"]);
  });

  it("não acha o que está em outra conversa, nem pela busca nem pelo id", async () => {
    assert.equal(await searchHistory(t.db, here, { query: "secreta" }, ZONE), 'Não achei nada com "secreta" nesta conversa.');
    const [other] = await t.db.select().from(messages).where(eq(messages.conversationId, there));
    assert.equal(await readHistoryMessage(t.db, here, other!.id, ZONE), `Não achei a mensagem ${other!.id} nesta conversa.`);
    assert.equal(await readHistoryMessage(t.db, here, short(other!.id), ZONE), `Não achei a mensagem ${short(other!.id)} nesta conversa.`);
    assert.match(await readHistoryMessage(t.db, there, short(other!.id), ZONE), /· pessoa\ndecisão do prazo secreta, de outra conversa$/);
  });

  it("sem palavras, pede o que procurar", async () => {
    assert.equal(await searchHistory(t.db, here, { query: "   " }, ZONE), "Diga o que procurar.");
  });
});

describe("as mais recentes, até o limite", () => {
  let lot: string;
  before(async () => {
    lot = await newConversation();
    await seed(lot, Array.from({ length: 35 }, (_, index) => ({ author: "person" as const, text: `lote ${index + 1}`, minute: index })));
  });
  /** Os números das mensagens achadas, na ordem em que vieram. */
  const numbers = (found: string) => [...found.matchAll(/: lote (\d+)$/gm)].map((match) => Number(match[1]));
  const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index);

  it("sem limite, as 10 mais recentes, em ordem de data", async () => {
    const found = await searchHistory(t.db, lot, { query: "lote" }, ZONE);
    assert.match(found, /^Achei 35 mensagens com "lote"; aqui estão as 10 mais recentes, em ordem:\n/);
    assert.deepEqual(numbers(found), range(26, 35));
  });

  it("com limite, até 30", async () => {
    assert.deepEqual(numbers(await searchHistory(t.db, lot, { query: "lote", limit: 3 }, ZONE)), [33, 34, 35]);
    const most = await searchHistory(t.db, lot, { query: "lote", limit: 100 }, ZONE);
    assert.match(most, /aqui estão as 30 mais recentes/);
    assert.deepEqual(numbers(most), range(6, 35));
  });
});

describe("o trecho e a leitura pelo id", () => {
  let place: string;
  let long: { id: string };
  let huge: { id: string };
  let lines: { id: string };
  let emoji: { id: string };

  before(async () => {
    place = await newConversation();
    const seeded = await seed(place, [
      { author: "person", text: `${"x".repeat(500)} o cofre é 4417 ${"y".repeat(500)}`, minute: 0 },
      { author: "person", text: `${"z".repeat(HISTORY_MESSAGE_CHARS)}FIM QUE NÃO VEM${"w".repeat(4_985)}`, minute: 1 },
      { author: "person", text: "primeira linha\n\nsegunda linha com o mapa", minute: 2 },
      { author: "person", text: "um", minute: 3, id: "dupl1234-0000-4000-8000-00000000000a" },
      { author: "person", text: "dois", minute: 4, id: "dupl1234-0000-4000-8000-00000000000b" },
      // Um emoji nas posições 20.000 e 20.001: o corte não pode parti-lo ao meio.
      { author: "person", text: `${"z".repeat(HISTORY_MESSAGE_CHARS - 1)}😀${"w".repeat(100)}`, minute: 5 },
    ]);
    [long, huge, lines, emoji] = [seeded[0]!, seeded[1]!, seeded[2]!, seeded[5]!];
  });

  it("mostra o trecho em volta da palavra, numa linha", async () => {
    const found = await searchHistory(t.db, place, { query: "cofre" }, ZONE);
    const line = found.split("\n")[1]!;
    const snippet = line.replace(/^\[\w{8}\] \S+ \S+ · pessoa: /, "");
    assert.ok(snippet.startsWith("…x") && snippet.endsWith("y…"), snippet);
    assert.ok(snippet.includes(" o cofre é 4417 "));
    assert.equal(snippet.length, 302);
    assert.match(await searchHistory(t.db, place, { query: "mapa" }, ZONE), /· pessoa: primeira linha segunda linha com o mapa\n/);
  });

  it("lê a mensagem inteira pelo id curto, pelo inteiro ou entre colchetes", async () => {
    const whole = `[${short(long.id)}] 02/12/2026 10:00 · pessoa\n${"x".repeat(500)} o cofre é 4417 ${"y".repeat(500)}`;
    assert.equal(await readHistoryMessage(t.db, place, short(long.id), ZONE), whole);
    assert.equal(await readHistoryMessage(t.db, place, long.id, ZONE), whole);
    assert.equal(await readHistoryMessage(t.db, place, `[${short(long.id)}]`, ZONE), whole);
    assert.equal(await readHistoryMessage(t.db, place, short(lines.id), ZONE), `[${short(lines.id)}] 02/12/2026 10:02 · pessoa\nprimeira linha\n\nsegunda linha com o mapa`);
  });

  it("acima de 20.000 caracteres, corta com uma nota", async () => {
    const read = await readHistoryMessage(t.db, place, short(huge.id), ZONE);
    assert.equal(read, `[${short(huge.id)}] 02/12/2026 10:01 · pessoa\n${"z".repeat(HISTORY_MESSAGE_CHARS)}\n(… cortada aqui: a mensagem tem 25.000 caracteres.)`);
  });

  it("o corte não parte um emoji ao meio: fica antes dele", async () => {
    const read = await readHistoryMessage(t.db, place, short(emoji.id), ZONE);
    assert.equal(read, `[${short(emoji.id)}] 02/12/2026 10:05 · pessoa\n${"z".repeat(HISTORY_MESSAGE_CHARS - 1)}\n(… cortada aqui: a mensagem tem 20.101 caracteres.)`);
  });

  it("recusa o id curto demais, o ambíguo e o que não existe, sem curinga", async () => {
    assert.equal(await readHistoryMessage(t.db, place, "abc", ZONE), "Mande o id com pelo menos 8 caracteres, como a busca mostra.");
    assert.equal(await readHistoryMessage(t.db, place, "dupl1234", ZONE), "Mais de uma mensagem começa com dupl1234; mande mais caracteres do id.");
    assert.match(await readHistoryMessage(t.db, place, "dupl1234-0000-4000-8000-00000000000b", ZONE), /· pessoa\ndois$/);
    assert.equal(await readHistoryMessage(t.db, place, "00000000", ZONE), "Não achei a mensagem 00000000 nesta conversa.");
    assert.equal(await readHistoryMessage(t.db, place, "%%%%%%%%", ZONE), "Não achei a mensagem %%%%%%%% nesta conversa.");
    assert.equal(await readHistoryMessage(t.db, place, "________", ZONE), "Não achei a mensagem ________ nesta conversa.");
  });
});

describe("pelo MCP, no turno do agente", () => {
  const call = (args: Record<string, unknown>) => `!mcp search_history ${JSON.stringify(args)}`;
  /** O agente chama a busca; devolve a resposta da ferramenta. */
  async function use(agent: string, args: Record<string, unknown>): Promise<string> {
    setScript({ [agent]: call(args) });
    const outcome = await t.neoterm.chat(agent, "procura no histórico");
    setScript({});
    return outcome.text.replace("[search_history] ", "");
  }
  async function say(agent: string, text: string, reply = "anotado") {
    setScript({ [agent]: reply });
    await t.neoterm.chat(agent, text);
    setScript({});
  }

  before(async () => {
    await makeAgent("busca");
    await makeAgent("vizinho");
    await say("vizinho", "o cofre do vizinho é 9999");
    await say("busca", "anota: o código do cofre é 4417");
  });

  it("o prompt de sistema diz para que serve a busca", async () => {
    const system = fakeCalls().filter((entry) => entry.agent === "busca").at(-1)!.system;
    assert.match(system, /\n- search_history: procura nas mensagens antigas desta conversa \(o que a pessoa disse, o que você respondeu, os avisos\), palavra por palavra\. Use quando o resumo de uma compactação não tiver um detalhe; com o id que a busca mostra, lê a mensagem inteira\.\n/);
  });

  it("acha na conversa do agente e lê pelo id; a conversa de outro agente fica de fora", async () => {
    const found = await use("busca", { query: "cofre" });
    assert.match(found, /^Achei 1 mensagem com "cofre", em ordem:\n\[(\w{8})\] \d\d\/\d\d\/\d{4} \d\d:\d\d · pessoa: anota: o código do cofre é 4417\nPara ler uma inteira, chame search_history com o id\.$/);
    const id = /\[(\w{8})\]/.exec(found)![1]!;
    assert.match(await use("busca", { id }), new RegExp(`^\\[${id}\\] \\S+ \\S+ · pessoa\\nanota: o código do cofre é 4417$`));
    // A resposta do agente também entra na busca, com o nome dele.
    assert.match(await use("busca", { query: "anotado", author: "agente" }), /· busca: anotado\n/);

    const neighbor = await mainConversation(t.db, (await ensureAgentRow(t.db, "vizinho")).id);
    const theirs = (await t.db.select().from(messages).where(eq(messages.conversationId, neighbor.id))).find((message) => message.author === "person");
    assert.equal(theirs?.text, "o cofre do vizinho é 9999");
    assert.equal(await use("busca", { id: theirs!.id }), `Não achei a mensagem ${theirs!.id} nesta conversa.`);
  });

  it("sem query nem id, recusa e diz o que mandar", async () => {
    assert.equal(await use("busca", {}), "Não deu: mande query (as palavras a procurar) ou id (a mensagem a ler).");
  });
});

describe("pelo MCP, num grupo", () => {
  const folder = join(ROOT, "projeto-busca");

  before(async () => {
    mkdirSync(folder, { recursive: true });
    await makeAgent("ha", { name: "ha" });
    await makeAgent("hb", { name: "hb" });
    const created = await t.api("/groups", { body: { slug: "busca", folder, members: ["ha", "hb"], coordinator: "ha" } });
    assert.equal(created.status, 201);
  });

  async function settle() {
    await waitFor(async () => !(await t.neoterm.state()).groups.find((group) => group.slug === "busca")?.busy, 20_000);
  }
  async function lastFrom(agent: string): Promise<string> {
    const { body } = await t.api<{ messages: { agent: string | null; text: string }[] }>("/groups/busca/messages");
    return body.messages.filter((message) => message.agent === agent).at(-1)!.text;
  }

  it("a busca é no grupo: a conversa direta do agente fica de fora, e o contrário também", async () => {
    setScript({ ha: "anotado" });
    await t.neoterm.chat("ha", "o wifi de casa é 1111");
    await t.api("/groups/busca/messages", { body: { text: "@ha o wifi do escritório é 2580" } });
    await settle();

    setScript({ ha: `!mcp search_history ${JSON.stringify({ query: "wifi", author: "pessoa" })}` });
    await t.api("/groups/busca/messages", { body: { text: "@ha procura no histórico" } });
    await settle();
    const inGroup = await lastFrom("ha");
    assert.match(inGroup, /^\[search_history\] Achei 1 mensagem com "wifi", em ordem:\n\[\w{8}\] \S+ \S+ · pessoa: @ha o wifi do escritório é 2580\n/);

    const direct = await t.neoterm.chat("ha", "procura no histórico");
    setScript({});
    assert.match(direct.text, /^\[search_history\] Achei 1 mensagem com "wifi", em ordem:\n\[\w{8}\] \S+ \S+ · pessoa: o wifi de casa é 1111\n/);
  });
});
