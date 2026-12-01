import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

/** Onde mora tudo o que é do usuário: agentes, memória, configuração. */
export const NEOTERM_HOME =
  process.env.NEOTERM_HOME ?? join(homedir(), ".neoterm");
export const AGENTS_DIR = join(NEOTERM_HOME, "agents");
export const USER_FILE = join(NEOTERM_HOME, "USER.md");
const SETTINGS_FILE = join(NEOTERM_HOME, "config.json");

/** A raiz deste repositório: onde ficam as migrações. */
export const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

export const DATABASE_FILE = process.env.NEOTERM_DATABASE ?? join(NEOTERM_HOME, "neoterm.db");
export const DAEMON_PORT = Number(process.env.NEOTERM_PORT ?? 4777);
export const DAEMON_URL = `http://127.0.0.1:${DAEMON_PORT}`;
export const CLAUDE_BIN = process.env.NEOTERM_CLAUDE_BIN ?? "claude";
/**
 * A pasta do Claude Code da conta principal, onde ficam as sessões das conversas (projects/). As
 * outras contas (src/accounts.ts) apontam para as sessões daqui. Os testes trocam por uma temporária.
 */
export const CLAUDE_HOME = process.env.NEOTERM_CLAUDE_HOME ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
/** As contas do Claude além da principal: uma pasta de configuração do Claude Code para cada uma. */
export const ACCOUNTS_DIR = join(NEOTERM_HOME, "accounts");

export const DEFAULT_MODEL = "claude-opus-5-5";

/** Os níveis de esforço de raciocínio do Claude Code (o --effort), do agente ou o padrão dos agentes. */
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

const Settings = z.object({
  defaultModel: z.string().min(1).default(DEFAULT_MODEL),
  /**
   * O esforço dos agentes que não têm um no AGENT.md (a tela de config). Sem isto, o turno roda sem
   * --effort: o padrão do Claude Code.
   */
  defaultEffort: z.enum(EFFORTS).optional(),
  timezone: z
    .string()
    .min(1)
    .default(() => Intl.DateTimeFormat().resolvedOptions().timeZone),
  /** A cor de destaque da interface (#RRGGBB); sem isto, o azul. */
  accent: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional(),
  /** O provedor que roda os agentes (src/providers.ts). */
  provider: z.string().min(1).optional(),
  /** As notas ficam abertas ao lado da conversa, acompanhando o agente aberto. */
  notesPinned: z.boolean().optional(),
  /** O repositório das skills do time (src/skills.ts): os agentes recebem o que está na main dele. */
  skills: z.string().optional(),
  /** A conta do Claude em uso (src/accounts.ts); sem isto, a principal. */
  account: z.string().optional(),
});
export type Settings = z.infer<typeof Settings>;

export async function readSettings(): Promise<Settings> {
  let raw: unknown = {};
  try {
    raw = JSON.parse(await readFile(SETTINGS_FILE, "utf8"));
  } catch (error) {
    if (!isMissingFile(error)) throw error;
  }
  return Settings.parse(raw);
}

export async function writeSettings(settings: Settings): Promise<void> {
  await writeFileAtomic(SETTINGS_FILE, `${JSON.stringify(settings, null, 2)}\n`);
}

/** Escreve num arquivo temporário e renomeia, para nunca deixar um arquivo pela metade. */
export async function writeFileAtomic(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, content, "utf8");
  await rename(temporary, path);
}

/**
 * Um caminho que a pessoa digitou, completo. Quem chama é o CLI ou a interface, que sabem de qual
 * pasta a pessoa está falando; o motor roda em outra (pelo launchd, em ~/.neoterm).
 */
export function absolutePath(path: string, cwd = process.cwd()): string {
  const trimmed = path.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/")) return join(homedir(), trimmed.slice(2));
  return resolve(cwd, trimmed);
}

export function isMissingFile(error: unknown): boolean {
  return (
    error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT"
  );
}

export async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isMissingFile(error)) return false;
    throw error;
  }
}

/** O texto de um arquivo, sem espaços nas pontas; nada se ele não existe ou está vazio. */
export async function readOptional(path: string): Promise<string | undefined> {
  try {
    const text = (await readFile(path, "utf8")).trim();
    return text || undefined;
  } catch (error) {
    if (isMissingFile(error)) return undefined;
    throw error;
  }
}
