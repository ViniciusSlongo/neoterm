import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { renderToString } from "ink";
import { makeAgent, makeFolder, startNeoterm, type TestNeoterm } from "./harness.ts";

const { parseMcpList, safeTarget } = await import("../src/integrations.ts");
const { renderIntegrations } = await import("../src/tui/integrations.ts");
type Integrations = Awaited<ReturnType<typeof import("../src/integrations.ts").listIntegrations>>;

let t: TestNeoterm;
before(async () => {
  t = await startNeoterm();
});
after(() => t.close());

describe("integrações (MCP)", () => {
  it("lê o claude mcp list: conta claude.ai, Claude Code e o status de cada uma", () => {
    const servers = parseMcpList(
      [
        "Checking MCP server health…",
        "",
        "claude.ai Google Drive: https://drivemcp.googleapis.com/mcp/v1 - ✔ Connected",
        "claude.ai Slack: https://mcp.slack.com/mcp - ! Needs authentication",
        "github: npx -y @modelcontextprotocol/server-github - ✗ Failed to connect",
        "local-db: node /Users/x/mcp/server.js - ⏸ Pending approval",
        "linha qualquer sem formato",
      ].join("\n"),
    );
    assert.deepEqual(
      servers.map((server) => [server.name, server.source, server.target, server.status]),
      [
        ["Google Drive", "conta", "drivemcp.googleapis.com", "connected"],
        ["Slack", "conta", "mcp.slack.com", "needs_auth"],
        ["github", "claude-code", "npx @modelcontextprotocol/server-github", "failed"],
        ["local-db", "claude-code", "node /Users/x/mcp/server.js", "pending"],
      ],
    );
    assert.ok(servers.every((server) => !server.agents), "nenhuma destas os agentes usam");
  });

  it("marca o Linear da conta: o que os agentes usam; o Linear do Claude Code pessoal não", () => {
    const servers = parseMcpList(
      [
        "claude.ai Linear: https://mcp.linear.app/mcp - ✔ Connected",
        "linear: https://mcp.linear.app/sse - ✔ Connected",
        "claude.ai Gmail: https://gmail.mcp.claude.com/mcp - ✔ Connected",
      ].join("\n"),
    );
    assert.deepEqual(
      servers.map((server) => [server.name, server.source, Boolean(server.agents)]),
      [
        ["Linear", "conta", true],
        ["linear", "claude-code", false],
        ["Gmail", "conta", false],
      ],
    );
  });

  it("nunca mostra tokens: da URL fica só o host; do comando, o programa", () => {
    assert.equal(safeTarget("https://api.exemplo.com/mcp?token=segredo123&key=abc"), "api.exemplo.com");
    assert.equal(safeTarget("https://user:senha@api.exemplo.com/x"), "api.exemplo.com");
    assert.equal(safeTarget("/usr/local/bin/meu-mcp --api-key segredo"), "meu-mcp");
    assert.equal(safeTarget("uvx mcp-server-sqlite --db-path /tmp/x.db"), "uvx mcp-server-sqlite");
  });

  it("a rota junta o Claude Code com os .mcp.json das pastas dos agentes, sem segredos", async () => {
    const folder = makeFolder("com-mcp");
    writeFileSync(
      join(folder, ".mcp.json"),
      JSON.stringify({ mcpServers: { banco: { command: "npx", args: ["-y", "@empresa/mcp-banco"], env: { DB_PASSWORD: "segredo" } } } }),
    );
    await makeAgent("integrado", { folders: [folder] });
    const { status, body } = await t.api<Integrations>("/integrations?refresh=1");
    assert.equal(status, 200);
    assert.equal(body.agentsUseThem, false, "a interface de antes continua avisando");
    assert.deepEqual(
      body.servers.map((server) => [server.name, server.source, server.status, Boolean(server.agents)]),
      [
        ["Google Drive", "conta", "connected", false],
        ["Slack", "conta", "needs_auth", false],
        ["Linear", "conta", "connected", true],
        ["github", "claude-code", "failed", false],
        ["banco", "projeto", "unchecked", false],
      ],
    );
    assert.ok(body.servers.find((server) => server.name === "banco")?.folder?.endsWith("com-mcp"));
    assert.doesNotMatch(JSON.stringify(body), /segredo/);
  });

  it("a tela diz que os agentes usam o Linear e marca a linha dele; com um motor de antes, o aviso de antes", () => {
    const screen = (data: Integrations) =>
      renderToString(renderIntegrations(data, { loading: false, error: null }), { columns: 400 })
        .split("\n")
        .map((line) => line.trimEnd());
    const servers: Integrations["servers"] = [
      { name: "Gmail", source: "conta", target: "gmail.mcp.claude.com", status: "connected" },
      { name: "Linear", source: "conta", target: "mcp.linear.app", status: "connected", agents: true },
    ];
    const now = screen({ checkedAt: new Date().toISOString(), servers, agentsUseThem: false });
    const text = now.join("\n");
    assert.match(text, /Os agentes do neoterm usam Linear: ler, criar e editar, sem apagar\. As outras integrações ficam fora deles/);
    assert.doesNotMatch(text, /ainda não usam/);
    assert.match(now.find((line) => line.includes("mcp.linear.app"))!, /Linear\s+conta claude\.ai\s+mcp\.linear\.app\s+◆ agentes$/);
    assert.doesNotMatch(now.find((line) => line.includes("gmail.mcp.claude.com"))!, /agentes/);
    // Um motor de antes não marca nenhuma.
    const before = screen({ checkedAt: new Date().toISOString(), servers: servers.map(({ agents: _, ...server }) => server), agentsUseThem: false }).join("\n");
    assert.match(before, /Os agentes do neoterm ainda não usam estas integrações\./);
    assert.doesNotMatch(before, /◆ agentes/);
  });
});
