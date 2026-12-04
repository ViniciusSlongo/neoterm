import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { compactHookOutputs } from "./compact-hook.ts";
import { argOf, fakeCalls, makeAgent, setScript, startNeoterm, type TestNeoterm } from "./harness.ts";

const { AUTOCOMPACT_WINDOW, COMPACTION_ENV, contextUsage, turnEnv } = await import("../src/runner/claude.ts");
const { COMPACT_INSTRUCTIONS } = await import("../src/agents/prompt.ts");

let t: TestNeoterm;
before(async () => {
  t = await startNeoterm();
  await makeAgent("longo", {});
});
after(() => t.close());

type Message = { author: string; text: string; meta: { context?: { used: number; window: number; compactAt?: number }; notice?: string } };
const messagesOf = async () => (await t.api<{ messages: Message[] }>("/agents/longo/messages")).body.messages;

describe("contexto da sessão", () => {
  it("lê o contexto da última chamada ao modelo e a janela", () => {
    const usage = contextUsage({
      usage: {
        input_tokens: 999,
        iterations: [
          { input_tokens: 1, cache_read_input_tokens: 10, cache_creation_input_tokens: 0, output_tokens: 1 },
          { input_tokens: 2, cache_read_input_tokens: 100, cache_creation_input_tokens: 20, output_tokens: 8 },
        ],
      },
      modelUsage: { "claude-opus-5-5": { contextWindow: 200000 } },
    });
    assert.deepEqual(usage, { used: 130, window: 200000, compactAt: 167000 });
    assert.equal(contextUsage({ usage: {} }), undefined);
  });

  it("o ponto de compactação: a janela até 400 mil, menos os 33 mil do resumo", () => {
    const at = (window: number) => contextUsage({ usage: { input_tokens: 10 }, modelUsage: { modelo: { contextWindow: window } } })?.compactAt;
    assert.equal(AUTOCOMPACT_WINDOW, 400_000);
    assert.equal(at(1_000_000), 367_000);
    assert.equal(at(400_000), 367_000);
    assert.equal(at(200_000), 167_000);
  });

  it("todo turno roda com --autocompact 400000 e guarda o contexto e o ponto na resposta", async () => {
    await t.neoterm.chat("longo", "oi");
    await t.neoterm.chat("longo", "de novo");
    const call = fakeCalls().filter((entry) => entry.agent === "longo").at(-1)!;
    assert.equal(argOf(call, "--autocompact"), "400000");
    // O que o resumo guarda vai pelo hook PreCompact, não pelo prompt de sistema.
    assert.deepEqual(compactHookOutputs(call.args), [`${COMPACT_INSTRUCTIONS}\n`]);
    assert.doesNotMatch(call.system, /Estado para continuar/);
    const replies = (await messagesOf()).filter((message) => message.author === "agent");
    assert.deepEqual(
      replies.map((message) => [message.meta.context?.window, message.meta.context?.compactAt]),
      [
        [200000, 167000],
        [200000, 167000],
      ],
    );
    assert.ok(replies[1]!.meta.context!.used > replies[0]!.meta.context!.used);
  });

  describe("as variáveis de compactação do Claude Code ficam fora do turno", () => {
    const planted = { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "1000000", CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "50", DISABLE_AUTO_COMPACT: "1", DISABLE_COMPACT: "1" };
    before(() => Object.assign(process.env, planted, { NEOTERM_TESTE_PASSA: "sim" }));
    after(() => {
      for (const name of [...Object.keys(planted), "NEOTERM_TESTE_PASSA"]) delete process.env[name];
    });

    it("com agente ou sem, com conta extra ou sem; o resto do ambiente passa", () => {
      assert.deepEqual(COMPACTION_ENV.toSorted(), Object.keys(planted).toSorted());
      const account = { name: "conta2", configDir: "/tmp/conta2" };
      const mcp = { url: "http://127.0.0.1:1/mcp", token: "x" };
      for (const turn of [{}, { agent: "longo", mcp }, { account }, { agent: "longo", mcp, account }]) {
        const env = turnEnv(turn);
        for (const name of COMPACTION_ENV) assert.equal(env[name], undefined, `${name} em ${JSON.stringify(turn)}`);
        assert.equal(env.NEOTERM_TESTE_PASSA, "sim");
        assert.equal(env.CLAUDE_CONFIG_DIR, "account" in turn ? "/tmp/conta2" : process.env.CLAUDE_CONFIG_DIR);
        if ("agent" in turn) assert.match(env.NEOTERM_AGENT ?? "", /^longo@/);
      }
    });

    it("o processo do turno não as recebe", async () => {
      await t.neoterm.chat("longo", "e o ambiente?");
      assert.deepEqual(fakeCalls().filter((entry) => entry.agent === "longo").at(-1)!.compactEnv, {});
    });
  });

  it("quando o Claude Code compacta, a conversa ganha um aviso antes da resposta", async () => {
    setScript({ longo: "!compactar\nsegui" });
    await t.neoterm.chat("longo", "continua");
    setScript({});
    const list = await messagesOf();
    const notice = list.findIndex((message) => message.meta.notice === "compacted");
    assert.ok(notice >= 0);
    assert.match(list[notice]!.text, /longo compactou o contexto/);
    assert.equal(list[notice + 1]?.text, "segui");
  });
});
