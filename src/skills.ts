import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rename, rm, stat, utimes } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { absolutePath, exists, NEOTERM_HOME, readOptional } from "./config.ts";

/*
 * As skills do time: um repositório git que é um plugin do Claude Code, com o MODO.md na raiz
 * (o `skills` do config.json). Os agentes recebem só o que está commitado na main: o neoterm extrai
 * esse commit para ~/.neoterm/skills/<commit>/, passa a pasta com --plugin-dir, e o MODO.md de lá
 * entra no prompt como <team_mode>. Uma edição em andamento (outra branch, arquivo não commitado)
 * não chega a ninguém até entrar na main.
 *
 * A cópia é só leitura e sem links simbólicos: um link na main que aponte para fora traria para os
 * agentes o que não foi commitado.
 */

export const SKILLS_DIR = join(NEOTERM_HOME, "skills");
const BRANCH = "main";
const MODE_FILE = "MODO.md";
/**
 * Uma versão substituída fica por um dia desde o último uso (o mtime da pasta, renovado a cada
 * turno que a usa): um turno que começou com ela ainda pode estar lendo.
 */
const KEEP_MS = 24 * 60 * 60_000;
const TEMPORARY = ".tmp-";

const run = promisify(execFile);

export type TeamSkills = { commit: string; pluginDir: string; mode?: string };

/** O que vale agora para os agentes; nada se não há repositório configurado ou commit na main. */
export async function teamSkills(configured: string | undefined): Promise<TeamSkills | undefined> {
  if (!configured?.trim()) return undefined;
  const repo = absolutePath(configured);
  try {
    const commit = await mainCommit(repo);
    if (!commit) {
      warnOnce(`as skills do time estão desligadas: ${repo} não tem a branch ${BRANCH}`);
      return undefined;
    }
    const pluginDir = join(SKILLS_DIR, commit);
    if (!(await exists(pluginDir))) await extractOnce(repo, commit, pluginDir);
    // Marca o uso: a poda conta o dia a partir daqui. Funciona com a pasta só leitura (quem é dono
    // pode mudar as datas), e uma falha aqui não impede o turno.
    const now = new Date();
    await utimes(pluginDir, now, now).catch(() => {});
    const mode = await readOptional(join(pluginDir, MODE_FILE));
    return { commit, pluginDir, ...(mode ? { mode } : {}) };
  } catch (error) {
    // Um repositório quebrado não pode parar os agentes: eles seguem sem as skills do time.
    warnOnce(`as skills do time estão desligadas: ${(error as Error).message.trim()}`);
    return undefined;
  }
}

async function mainCommit(repo: string): Promise<string | undefined> {
  try {
    const { stdout } = await run("git", ["-C", repo, "rev-parse", "--verify", "--quiet", `refs/heads/${BRANCH}^{commit}`]);
    return stdout.trim() || undefined;
  } catch (error) {
    // 1 é "essa branch não existe"; o resto (pasta errada, não é um repositório) sobe com a mensagem do git.
    if ((error as { code?: unknown }).code === 1) return undefined;
    throw error;
  }
}

/** Turnos que começam juntos depois de um commit novo esperam a mesma extração. */
const extracting = new Map<string, Promise<void>>();

function extractOnce(repo: string, commit: string, target: string): Promise<void> {
  let pending = extracting.get(commit);
  if (!pending) {
    pending = extract(repo, commit, target).finally(() => extracting.delete(commit));
    extracting.set(commit, pending);
  }
  return pending;
}

/** Extrai o commit (só o que está nele, pelo git archive) e troca a pasta de uma vez. */
async function extract(repo: string, commit: string, target: string): Promise<void> {
  await mkdir(SKILLS_DIR, { recursive: true });
  const temporary = await mkdtemp(`${target}${TEMPORARY}`);
  const tarball = `${temporary}.tar`;
  try {
    await run("git", ["-C", repo, "archive", "--format=tar", "-o", tarball, commit]);
    await run("tar", ["-xf", tarball, "-C", temporary]);
    await run("find", [temporary, "-type", "l", "-delete"]);
    try {
      await rename(temporary, target);
    } catch (error) {
      // Outro processo extraiu o mesmo commit ao mesmo tempo: vale a dele.
      if (!(await exists(target))) throw error;
      return;
    }
    await run("chmod", ["-R", "a-w", target]);
  } finally {
    await removeTree(temporary);
    await rm(tarball, { force: true });
  }
  await prune(target);
}

async function prune(current: string): Promise<void> {
  const old = Date.now() - KEEP_MS;
  for (const entry of await readdir(SKILLS_DIR, { withFileTypes: true })) {
    const path = join(SKILLS_DIR, entry.name);
    if (!entry.isDirectory() || entry.name.includes(TEMPORARY) || path === current) continue;
    // Outra poda pode ter apagado a pasta entre o readdir e aqui.
    const info = await stat(path).catch(() => undefined);
    if (info && info.mtimeMs < old) await removeTree(path);
  }
}

/** A cópia é só leitura: devolve a escrita antes de apagar. */
async function removeTree(path: string): Promise<void> {
  if (!(await exists(path))) return;
  await run("chmod", ["-R", "u+w", path]).catch(() => {});
  await rm(path, { recursive: true, force: true });
}

let lastWarning = "";
function warnOnce(message: string): void {
  if (message === lastWarning) return;
  lastWarning = message;
  console.error(message);
}
