import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/*
 * Um neoterm de teste: pasta e banco próprios num diretório temporário, o "claude falso" no lugar do
 * Claude Code e o motor ouvindo numa porta livre. Os módulos leem as variáveis de ambiente ao
 * carregar, então este arquivo as define antes de importar qualquer coisa do neoterm.
 */

export const ROOT = mkdtempSync(join(tmpdir(), "neoterm-test-"));
export const HOME = join(ROOT, "home");
export const FAKE_STATE = join(ROOT, "fake");
export const SCRIPT_FILE = join(ROOT, "script.json");

// Rodando dentro de um processo de agente (um agente rodando os testes), o ambiente traz a marca dele
// e a trava de push do motor de verdade: fora com elas, para o teste só ver o neoterm dele.
delete process.env.NEOTERM_AGENT;
// A conta do Claude de quem roda os testes não entra: a principal dos testes é uma pasta temporária.
delete process.env.CLAUDE_CONFIG_DIR;
for (const key of Object.keys(process.env)) if (/^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$/.test(key)) delete process.env[key];

process.env.NEOTERM_HOME = HOME;
process.env.NEOTERM_DATABASE = join(HOME, "neoterm.db");
/** A pasta do Claude Code da conta principal nos testes (as sessões que as outras contas compartilham). */
export const CLAUDE_HOME = join(ROOT, "claude");
process.env.NEOTERM_CLAUDE_HOME = CLAUDE_HOME;
process.env.NEOTERM_CLAUDE_BIN = fileURLToPath(new URL("./fixtures/fake-claude.mjs", import.meta.url));
process.env.FAKE_CLAUDE_STATE = FAKE_STATE;
process.env.FAKE_CLAUDE_SCRIPT = SCRIPT_FILE;
mkdirSync(HOME, { recursive: true });
writeFileSync(join(HOME, "config.json"), JSON.stringify({ defaultModel: "claude-haiku-5-5", timezone: "America/Sao_Paulo" }));

// Trava de segurança: se algum teste importou src/ antes deste arquivo, src/config.ts já leu os
// caminhos de verdade (~/.neoterm, o banco real, o `claude` real) e o teste mexeria nos dados de
// quem roda. Melhor não rodar nada.
const config = await import("../src/config.ts");
if (
  config.NEOTERM_HOME !== HOME ||
  config.DATABASE_FILE !== process.env.NEOTERM_DATABASE ||
  config.CLAUDE_BIN !== process.env.NEOTERM_CLAUDE_BIN ||
  config.CLAUDE_HOME !== CLAUDE_HOME
) {
  throw new Error(
    "src/config.ts foi carregado antes do test/harness.ts e aponta para o ~/.neoterm de verdade. " +
      "Importe o harness antes de qualquer coisa de src/ (ou importe src/ com await import depois dele).",
  );
}

const { applyMigrations, connect } = await import("../src/db/client.ts");
const { Neoterm } = await import("../src/app.ts");
const { listen } = await import("../src/daemon/server.ts");
const { createAgent } = await import("../src/agents/identity.ts");

export type TestNeoterm = Awaited<ReturnType<typeof startNeoterm>>;

export async function startNeoterm(options: { now?: () => Date; askWaitMs?: number; idleMs?: number; reviewTurnMs?: number; checkLimitMs?: number; loginLimitMs?: number } = {}) {
  const connection = connect();
  await applyMigrations(connection);
  const neoterm = new Neoterm(connection.db, options);
  const { server, port } = await listen(neoterm, 0);
  const base = `http://127.0.0.1:${port}`;
  const api = async <T = Record<string, unknown>>(path: string, init: { method?: string; body?: unknown } = {}) => {
    const response = await fetch(`${base}${path}`, {
      method: init.method ?? (init.body === undefined ? "GET" : "POST"),
      headers: { "content-type": "application/json" },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : {}) as T };
  };
  return {
    neoterm,
    db: connection.db,
    base,
    api,
    async close() {
      neoterm.stop();
      await new Promise((resolve) => server.close(resolve));
      connection.close();
    },
  };
}

/** Uma pasta do "computador" para o escopo de um agente. */
export function makeFolder(name: string): string {
  const repo = join(ROOT, "repos", name);
  mkdirSync(repo, { recursive: true });
  return repo;
}

export async function makeAgent(
  slug: string,
  extra: { name?: string; title?: string; role?: string; folders?: string[] } = {},
) {
  await createAgent({
    slug,
    folders: extra.folders ?? [makeFolder(slug)],
    name: extra.name ?? slug,
    title: extra.title ?? `Agente ${slug}`,
    role: extra.role ?? `Você é o agente ${slug} de teste.`,
  });
}

/** O roteiro do claude falso; uma lista recomeça do primeiro item a cada setScript. */
export function setScript(script: Record<string, string | string[]>): void {
  for (const agent of Object.keys(script)) rmSync(join(FAKE_STATE, `counter-${agent}.txt`), { force: true });
  writeFileSync(SCRIPT_FILE, JSON.stringify(script));
}

export type FakeCall = {
  agent: string;
  cwd: string;
  configDir: string | null;
  /** As variáveis de compactação do Claude Code que chegaram ao processo. */
  compactEnv: Record<string, string>;
  args: string[];
  prompt: string;
  system: string;
  at: number;
};

export function fakeCalls(): FakeCall[] {
  try {
    return readFileSync(join(FAKE_STATE, "calls.jsonl"), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as FakeCall);
  } catch {
    return [];
  }
}

/** As vezes em que o neoterm fechou a entrada do Claude (falso) com ele ainda trabalhando. */
export function closedEarly(): { agent: string; at: number }[] {
  try {
    return readFileSync(join(FAKE_STATE, "closed-early.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { agent: string; at: number });
  } catch {
    return [];
  }
}

export function argOf(call: FakeCall, name: string): string | undefined {
  const index = call.args.indexOf(name);
  return index === -1 ? undefined : call.args[index + 1];
}

export async function waitFor<T>(check: () => Promise<T | undefined | false> | T | undefined | false, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value as T;
    if (Date.now() > deadline) throw new Error("waitFor: o tempo acabou");
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}
