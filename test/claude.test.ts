import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  AGENT_CONNECTORS,
  claudeArgs,
  DENIED_CONNECTOR_TOOLS,
  describeToolInput,
  folderMcpServers,
  planLimitRetryAt,
  stderrNoise,
  toEvents,
} from "../src/runner/claude.ts";
import { COMPACT_INSTRUCTIONS } from "../src/agents/prompt.ts";
import { compactHookOutputs } from "./compact-hook.ts";

const cwd = "/home/x/agente/workspace";

describe("stream-json do Claude Code", () => {
  it("traduz início, ferramenta, erro de ferramenta, texto e resultado", () => {
    const lines = [
      { type: "system", subtype: "init", session_id: "s1", model: "claude-haiku-5-5" },
      {
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: `${cwd}/a.txt` } }] },
      },
      {
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "negado\ndetalhe" }] },
      },
      { type: "assistant", message: { content: [{ type: "thinking" }, { type: "text", text: "Pronto." }] } },
      { type: "result", subtype: "success", is_error: false, result: "Pronto.", duration_ms: 1200 },
    ];
    const events = lines.flatMap((line) => [...toEvents(line, cwd)]);
    assert.deepEqual(events, [
      { type: "init", sessionId: "s1", model: "claude-haiku-5-5" },
      { type: "tool", id: "t1", name: "Read", detail: "a.txt" },
      { type: "tool_result", id: "t1", error: "negado" },
      { type: "text", text: "Pronto." },
      { type: "result", ok: true, text: "Pronto.", durationMs: 1200 },
    ]);
  });

  it("lê o uso do plano", () => {
    const [event] = [
      ...toEvents(
        {
          type: "rate_limit_event",
          rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.03, resetsAt: 1795649400 } } },
        },
        cwd,
      ),
    ];
    assert.equal(event?.type, "plan_usage");
    if (event?.type === "plan_usage") assert.equal(event.usage.fiveHour?.utilization, 0.03);
  });

  it("resume o que cada ferramenta fez numa linha", () => {
    assert.equal(describeToolInput("Bash", { command: "npm test\nmais" }, cwd), "npm test");
    assert.equal(describeToolInput("Edit", { file_path: "/fora/b.ts" }, cwd), "/fora/b.ts");
    assert.equal(describeToolInput("WebSearch", { query: "neoterm" }, cwd), "neoterm");
  });
});

describe("limite do plano", () => {
  // 29/11/2026 21:10 em São Paulo (UTC-3).
  const now = new Date("2026-11-30T00:10:20.000Z");

  it("tenta de novo 1 min depois da hora que o aviso diz, no fuso dele", () => {
    const at = (text: string) => planLimitRetryAt(text, now)?.toISOString();
    assert.equal(at("You've hit your 5-hour limit · resets 11:30pm (America/Sao_Paulo)"), "2026-11-30T02:31:00.000Z");
    assert.equal(at("You've hit your 5-hour limit · resets 3:30am (America/Sao_Paulo)"), "2026-11-30T06:31:00.000Z");
    assert.equal(at("You've hit your 5-hour limit · resets 9pm (America/Sao_Paulo)"), "2026-12-01T00:01:00.000Z");
    assert.equal(at("You've hit your limit · resets 12am (UTC)"), "2026-12-01T00:01:00.000Z");
    assert.equal(at("You've hit your limit · resets 12:15pm (UTC)"), "2026-11-30T12:16:00.000Z");
  });

  it("lê o aviso com data, que o Claude Code usa quando a renovação está a mais de 24 h", () => {
    const at = (text: string) => planLimitRetryAt(text, now)?.toISOString();
    assert.equal(at("You've hit your weekly limit · resets Dec 6, 5am (America/Sao_Paulo)"), "2026-12-06T08:01:00.000Z");
    assert.equal(at("You've hit your weekly limit · resets Dec 6, 5:30am (America/Sao_Paulo) · progress saved"), "2026-12-06T08:31:00.000Z");
    assert.equal(at("You've hit your weekly limit · resets Jan 2, 2027, 9pm (UTC)"), "2027-01-02T21:01:00.000Z");
    // Sem a hora: o começo daquele dia no fuso.
    assert.equal(at("You've hit your weekly limit · resets Dec 6 (UTC)"), "2026-12-06T00:01:00.000Z");
  });

  it("sem o fuso, lê a hora no fuso da máquina", () => {
    // A próxima vez em que o relógio local marca 23:30, mais 1 minuto.
    const reset = new Date(now);
    reset.setHours(23, 30, 0, 0);
    if (reset.getTime() < now.getTime() - (now.getTime() % 60_000)) reset.setDate(reset.getDate() + 1);
    assert.equal(planLimitRetryAt("You've hit your 5-hour limit · resets 11:30pm", now)?.toISOString(), new Date(reset.getTime() + 60_000).toISOString());
  });

  it("sem hora no aviso, usa a janela do plano que se esgotou; sem ela, tenta de novo em 30 min", () => {
    const usage = {
      fiveHour: { utilization: 0.4, resetsAt: new Date("2026-11-30T03:00:00.000Z") },
      sevenDay: { utilization: 1, resetsAt: new Date("2026-12-03T11:00:00.000Z") },
    };
    assert.equal(planLimitRetryAt("You've hit your weekly limit · resets sometime soon", now, usage)?.toISOString(), "2026-12-03T11:01:00.000Z");
    // Uma data já passada não vale: cai na janela do uso.
    assert.equal(planLimitRetryAt("You've hit your weekly limit · resets Nov 1, 8am (UTC)", now, usage)?.toISOString(), "2026-12-03T11:01:00.000Z");
    assert.equal(planLimitRetryAt("Claude usage limit reached.", now, null)?.toISOString(), "2026-11-30T00:40:20.000Z");
    assert.equal(planLimitRetryAt("You've hit your limit · resets 7:15pm (Lugar/Nenhum)", now)?.toISOString(), "2026-11-30T00:40:20.000Z");
  });

  it("outro erro não é o limite", () => {
    assert.equal(planLimitRetryAt("o motor parou no meio desta execução", now), undefined);
    assert.equal(planLimitRetryAt("API Error: 500 Internal Server Error", now), undefined);
  });
});

describe("argumentos do claude", () => {
  const base = {
    prompt: "oi",
    cwd,
    model: "claude-opus-5-5",
    systemPrompt: "<identity>x</identity>",
    addDirs: ["/srv/dados"],
    sessionId: "11111111-1111-1111-1111-111111111111",
  };

  it("começa uma sessão nova com --session-id e continua com --resume", () => {
    const fresh = claudeArgs({ ...base, resume: false });
    assert.deepEqual(fresh.slice(-2), ["--session-id", base.sessionId]);
    const resumed = claudeArgs({ ...base, resume: true });
    assert.deepEqual(resumed.slice(-2), ["--resume", base.sessionId]);
  });

  it("roda sem pedir permissão, com as pastas do agente e sem a configuração pessoal", () => {
    const args = claudeArgs({ ...base, resume: false });
    assert.ok(args.includes("--dangerously-skip-permissions"));
    for (const flag of ["--tools", "--allowedTools", "--disallowedTools", "--permission-prompts"]) {
      assert.ok(!args.includes(flag), `sem ${flag}`);
    }
    assert.equal(args[args.indexOf("--add-dir") + 1], "/srv/dados");
    assert.equal(args[args.indexOf("--setting-sources") + 1], "project");
    assert.ok(args.includes("--strict-mcp-config"));
    assert.ok(!args.includes("--bare"), "--bare desliga o login do plano");
    assert.equal(args[args.indexOf("--system-prompt-snapshot") + 1], "off", "o prompt de cada turno vale");
  });

  it("sem conectores (o revisor): só os servidores do --mcp-config, sem lista de permitidos", () => {
    const args = claudeArgs({ ...base, resume: false });
    assert.ok(args.includes("--strict-mcp-config"));
    assert.ok(!args.includes("--settings"));
    assert.ok(!args.includes("--disallowedTools"));
  });

  it("com o Linear (os agentes): sem --strict-mcp-config, só o neoterm e o Linear permitidos, sem o que apaga, mescla ou compartilha", () => {
    const mcp = { url: "http://127.0.0.1:4777/mcp", token: "a".repeat(48) };
    const args = claudeArgs({ ...base, resume: false, mcp, connectors: AGENT_CONNECTORS });
    assert.ok(!args.includes("--strict-mcp-config"), "os conectores da conta só entram sem ele");
    assert.deepEqual(JSON.parse(args[args.indexOf("--settings") + 1]!), {
      allowedMcpServers: [{ serverUrl: "http://127.0.0.1:4777/mcp" }, { serverUrl: "https://mcp.linear.app/*" }],
    });
    assert.deepEqual(args[args.indexOf("--disallowedTools") + 1]!.split(","), [...DENIED_CONNECTOR_TOOLS]);
    assert.deepEqual(DENIED_CONNECTOR_TOOLS, [
      "mcp__claude_ai_*__delete_*",
      "mcp__claude_ai_*__merge_*",
      "mcp__claude_ai_*__update_diff",
      "mcp__claude_ai_*__submit_diff_review",
      "mcp__claude_ai_*__resolve_diff_thread",
      "mcp__claude_ai_*__save_diff_comment",
      "mcp__claude_ai_*__share_*",
      "mcp__claude_ai_*__unshare_*",
      "mcp__claude_ai_*__mark_notification",
    ]);
    assert.deepEqual([...AGENT_CONNECTORS], ["https://mcp.linear.app/*"], "só o Linear");
    // As ferramentas do neoterm continuam pelo --mcp-config, com a chave desta execução.
    assert.match(args[args.indexOf("--mcp-config") + 1]!, /"url":"http:\/\/127\.0\.0\.1:4777\/mcp"/);
    // O que vem depois de --disallowedTools não é lido como mais uma ferramenta: ele vale um argumento só.
    assert.match(args[args.indexOf("--disallowedTools") + 2]!, /^--/);
  });

  it("os servidores dos .mcp.json da pasta e das de cima ficam fora, pelo nome, mesmo os do Linear; um quebrado não conta", () => {
    const root = mkdtempSync(join(tmpdir(), "neoterm-mcpjson-"));
    const folder = join(root, "p", "agente");
    mkdirSync(folder, { recursive: true });
    const linear = { type: "http", url: "https://mcp.linear.app/mcp" };
    writeFileSync(join(folder, ".mcp.json"), JSON.stringify({ mcpServers: { "linear-proj": linear } }));
    writeFileSync(join(root, "p", ".mcp.json"), JSON.stringify({ mcpServers: { outro: { type: "http", url: "https://example.com/mcp" }, "linear-proj": linear } }));
    writeFileSync(join(root, ".mcp.json"), "{ quebrado");
    const links = mkdtempSync(join(tmpdir(), "neoterm-mcpjson-link-"));
    try {
      const mcp = { url: "http://127.0.0.1:4777/mcp", token: "a".repeat(48) };
      const settings = (cwd: string) => {
        const args = claudeArgs({ ...base, cwd, resume: false, mcp, connectors: AGENT_CONNECTORS });
        return JSON.parse(args[args.indexOf("--settings") + 1]!) as Record<string, unknown>;
      };
      assert.deepEqual(settings(folder), {
        allowedMcpServers: [{ serverUrl: "http://127.0.0.1:4777/mcp" }, { serverUrl: "https://mcp.linear.app/*" }],
        disabledMcpjsonServers: ["linear-proj", "outro"],
      });
      assert.deepEqual(settings(join(root, "p")).disabledMcpjsonServers, ["outro", "linear-proj"], "o mais perto primeiro");
      assert.deepEqual(folderMcpServers(join(folder, "nao-existe")), ["linear-proj", "outro"], "anda para cima mesmo de uma pasta que não existe");
      // Só o quebrado: nenhum servidor, e o --settings de sempre.
      assert.deepEqual(settings(root), { allowedMcpServers: [{ serverUrl: "http://127.0.0.1:4777/mcp" }, { serverUrl: "https://mcp.linear.app/*" }] });
      // Pelo caminho real, o que o Claude Code vê (/tmp é /private/tmp): o "outro" só está acima da
      // pasta real, não acima do atalho.
      const link = join(links, "atalho");
      symlinkSync(folder, link);
      assert.deepEqual(folderMcpServers(link), ["linear-proj", "outro"]);
      // Sem conectores (o revisor), o --strict-mcp-config já tira os .mcp.json: sem --settings.
      const strict = claudeArgs({ ...base, cwd: folder, resume: false, mcp });
      assert.ok(strict.includes("--strict-mcp-config"));
      assert.ok(!strict.includes("--settings"));
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(links, { recursive: true, force: true });
    }
  });

  it("com as instruções da compactação: um hook PreCompact nas --settings, que imprime o texto exato", () => {
    // Aspas simples, $, crase, barra, % e quebra de linha passam pelo shell sem mudar.
    const text = "Linha 1: 'aspas', \"duplas\", $HOME, `crase`, \\n literal e 100%s.\nLinha 2.";
    const strict = claudeArgs({ ...base, resume: false, compactInstructions: text });
    assert.ok(strict.includes("--strict-mcp-config"), "sem conectores, continua sem eles");
    assert.deepEqual(Object.keys(JSON.parse(strict[strict.indexOf("--settings") + 1]!)), ["hooks"]);
    assert.deepEqual(compactHookOutputs(strict), [`${text}\n`]);
    assert.deepEqual(compactHookOutputs(claudeArgs({ ...base, resume: false, compactInstructions: COMPACT_INSTRUCTIONS })), [`${COMPACT_INSTRUCTIONS}\n`]);

    // Com o Linear, as --settings levam o hook e a lista de permitidos juntos.
    const mcp = { url: "http://127.0.0.1:4777/mcp", token: "a".repeat(48) };
    const linear = claudeArgs({ ...base, resume: false, mcp, connectors: AGENT_CONNECTORS, compactInstructions: text });
    assert.equal(linear.filter((arg) => arg === "--settings").length, 1);
    const settings = JSON.parse(linear[linear.indexOf("--settings") + 1]!) as Record<string, unknown>;
    assert.deepEqual(settings.allowedMcpServers, [{ serverUrl: "http://127.0.0.1:4777/mcp" }, { serverUrl: "https://mcp.linear.app/*" }]);
    assert.deepEqual(compactHookOutputs(linear), [`${text}\n`]);
    assert.deepEqual(linear.slice(linear.indexOf("--disallowedTools"), linear.indexOf("--disallowedTools") + 2), ["--disallowedTools", DENIED_CONNECTOR_TOOLS.join(",")]);

    // Sem as instruções (o revisor), nenhum hook.
    assert.deepEqual(compactHookOutputs(claudeArgs({ ...base, resume: false, mcp, connectors: AGENT_CONNECTORS })), []);
  });

  it("o erro de um turno que caiu não traz o aviso dos conectores barrados", () => {
    const stderr = [
      "Warning: claude.ai MCP servers blocked by enterprise policy: claude.ai Gmail, claude.ai Google Drive",
      "Warning: MCP server blocked by enterprise policy: pessoal",
      "Error: o claude caiu",
    ].join("\n");
    assert.equal(stderrNoise(stderr).trim(), "Error: o claude caiu");
    assert.equal(stderrNoise("Warning: outra coisa\nfalhou").trim(), "Warning: outra coisa\nfalhou", "os outros avisos ficam");
  });
});

describe("ferramentas do neoterm na tela", () => {
  it("mostra o que importa, não o JSON", () => {
    assert.equal(
      describeToolInput("mcp__neoterm__create_routine", { title: "revisar-emails", cron: "0 9 * * 1-5", instruction: "x" }, cwd),
      "revisar-emails · 0 9 * * 1-5",
    );
    assert.equal(describeToolInput("mcp__neoterm__remember", { fact: "prefere respostas curtas" }, cwd), "prefere respostas curtas");
    assert.equal(
      describeToolInput("mcp__neoterm__schedule_followup", { minutes: 60, reason: "conferir o build" }, cwd),
      "em 60 min · conferir o build",
    );
  });
});
