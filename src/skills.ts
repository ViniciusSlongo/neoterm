import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { isMissingFile, NEOTERM_HOME } from "./config.ts";

/*
 * As skills do time: um repositório git que é um plugin do Claude Code, com o MODO.md na raiz
 * (o `skills` do config.json). Os agentes recebem só o que está commitado na main: o neoterm extrai
 * esse commit para ~/.neoterm/skills/<commit>/, passa a pasta com --plugin-dir, e o MODO.md de lá
 * entra no prompt como <team_mode>. Uma edição em andamento (outra branch, arquivo não commitado)
 * não chega a ninguém até entrar na main.
 */

export const SKILLS_DIR = join(NEOTERM_HOME, "skills");
const BRANCH = "main";
const MODE_FILE = "MODO.md";
/** As versões extraídas que ficam: um turno que começou antes de um commit novo ainda lê a dele. */
const KEEP = 3;

const run = promisify(execFile);

export type TeamSkills = { commit: string; pluginDir: string; mode?: string };

/** O que vale agora para os agentes; nada se não há repositório configurado ou commit na main. */
export async function teamSkills(repo: string | undefined): Promise<TeamSkills | undefined> {
  if (!repo) return undefined;
  try {
    const commit = await mainCommit(repo);
    if (!commit) {
      warnOnce(`as skills do time estão desligadas: ${repo} não tem a branch ${BRANCH}`);
      return undefined;
    }
    const pluginDir = join(SKILLS_DIR, commit);
    if (!(await exists(pluginDir))) await extract(repo, commit, pluginDir);
    const mode = (await readOptional(join(pluginDir, MODE_FILE)))?.trim();
    return { commit, pluginDir, ...(mode ? { mode } : {}) };
  } catch (error) {
    // Um repositório quebrado não pode parar os agentes: eles seguem sem as skills do time.
    warnOnce(`as skills do time estão desligadas: ${(error as Error).message}`);
    return undefined;
  }
}

async function mainCommit(repo: string): Promise<string | undefined> {
  try {
    const { stdout } = await run("git", ["-C", repo, "rev-parse", "--verify", "--quiet", `refs/heads/${BRANCH}^{commit}`]);
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Extrai o commit (só o que está nele, pelo git archive) e troca a pasta de uma vez. */
async function extract(repo: string, commit: string, target: string): Promise<void> {
  await mkdir(SKILLS_DIR, { recursive: true });
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
  const tarball = `${temporary}.tar`;
  try {
    await mkdir(temporary);
    await run("git", ["-C", repo, "archive", "--format=tar", "-o", tarball, commit]);
    await run("tar", ["-xf", tarball, "-C", temporary]);
    try {
      await rename(temporary, target);
    } catch (error) {
      // Outro turno extraiu o mesmo commit ao mesmo tempo: vale a dele.
      if (!(await exists(target))) throw error;
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
    await rm(tarball, { force: true });
  }
  await prune(target);
}

async function prune(current: string): Promise<void> {
  const entries = await readdir(SKILLS_DIR, { withFileTypes: true });
  const versions = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory() && !entry.name.endsWith(".tmp") && join(SKILLS_DIR, entry.name) !== current)
      .map(async (entry) => ({ path: join(SKILLS_DIR, entry.name), at: (await stat(join(SKILLS_DIR, entry.name))).mtimeMs })),
  );
  versions.sort((a, b) => b.at - a.at);
  for (const old of versions.slice(KEEP - 1)) await rm(old.path, { recursive: true, force: true });
}

let lastWarning = "";
function warnOnce(message: string): void {
  if (message === lastWarning) return;
  lastWarning = message;
  console.error(message);
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isMissingFile(error)) return false;
    throw error;
  }
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isMissingFile(error)) return undefined;
    throw error;
  }
}
