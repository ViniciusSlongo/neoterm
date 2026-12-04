import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

/*
 * A trava de push dos agentes (Parte 3 da ferramenta de revisão): um processo de agente só sobe pelo
 * git o commit aprovado numa revisão do neoterm. O push manual da pessoa passa.
 *
 * PELO AMBIENTE, SEM MEXER NOS REPOSITÓRIOS. Todo processo de agente (o que leva NEOTERM_AGENT) roda
 * com um hook pre-push a mais, dado pela configuração do git no ambiente (GIT_CONFIG_COUNT,
 * hook.<nome>.command e hook.<nome>.event). Um hook pela configuração soma-se aos do repositório (os
 * da pasta de hooks dele, padrão ou core.hooksPath), que continuam rodando como sempre. Nada é
 * gravado nos repositórios. Trocar o core.hooksPath pelo ambiente calaria os hooks do repositório, e
 * repassar cada um custaria uns 140 ms por commit.
 *
 * O hook (bin/push-gate.js) pergunta ao motor, para cada ref que sobe, se o commit foi aprovado (GET
 * /reviews/approved/<sha>). Na dúvida, recusa: o motor fora do ar, uma resposta estranha, ou o
 * endereço do motor desconhecido (o revisor roda sem as ferramentas do neoterm e não sobe nada).
 *
 * É uma trava contra engano, não contra quem quer burlar: `git push --no-verify` a pula, e um agente
 * pode apagar as variáveis. A recusa diz para não contornar.
 */

/** O nome do hook na configuração do git. */
export const GATE_HOOK = "neoterm-push-gate";
const GATE_ENTRY = fileURLToPath(new URL("../../bin/push-gate.js", import.meta.url));
/** Quanto o hook espera o motor responder, por commit. */
const ASK_TIMEOUT_MS = 10_000;
/** Um SHA completo (SHA-1 ou SHA-256). */
export const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

const run = promisify(execFile);

/**
 * O que o ambiente de um processo de agente ganha para a trava: o hook pre-push, depois das entradas
 * de configuração que o ambiente já tiver. `motor` é o endereço do motor ("" se não se sabe: aí
 * nada sobe).
 */
export function pushGateEnv(env: NodeJS.ProcessEnv, motor: string): Record<string, string> {
  const count = Number(env.GIT_CONFIG_COUNT ?? 0);
  const first = Number.isInteger(count) && count >= 0 ? count : 0;
  const command = [process.execPath, GATE_ENTRY, motor].map(shellQuote).join(" ");
  return {
    GIT_CONFIG_COUNT: String(first + 2),
    [`GIT_CONFIG_KEY_${first}`]: `hook.${GATE_HOOK}.command`,
    [`GIT_CONFIG_VALUE_${first}`]: command,
    [`GIT_CONFIG_KEY_${first + 1}`]: `hook.${GATE_HOOK}.event`,
    [`GIT_CONFIG_VALUE_${first + 1}`]: "pre-push",
  };
}

/** Entre aspas simples, para um shell POSIX: o com que o git roda o hook, e o dos hooks do Claude Code. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export type PushCheck = { ok: boolean; message: string };

/**
 * Confere um push: `lines` é a entrada do pre-push ("<ref local> <sha local> <ref remota> <sha
 * remoto>" por linha). Passa sem conferir fora de um processo de agente (sem `agent`). Apagar uma
 * ref remota não sobe nada e passa; uma ref que já está no remoto também. Uma tag anotada vale pelo
 * commit em que aponta.
 */
export async function checkPush(input: { lines: string; motor: string; agent: string | undefined; cwd: string }): Promise<PushCheck> {
  if (!input.agent) return { ok: true, message: "" };
  const refused: string[] = [];
  let unknown = false;
  for (const line of input.lines.split("\n")) {
    const [localRef, localSha, remoteRef, remoteSha] = line.trim().split(/\s+/);
    if (!localRef || !localSha || !remoteRef) continue;
    if (/^0+$/.test(localSha) || localSha === remoteSha) continue;
    const commit = await commitOf(input.cwd, localSha);
    if (!commit) {
      refused.push(`- ${remoteRef} (${localRef}, ${localSha.slice(0, 7)}): não é um commit`);
      continue;
    }
    const answer = await approved(input.motor, commit);
    if (answer === true) continue;
    if (answer === false) refused.push(`- ${remoteRef} (${localRef}), commit ${commit.slice(0, 7)}: sem revisão aprovada`);
    else {
      unknown = true;
      refused.push(`- ${remoteRef} (${localRef}), commit ${commit.slice(0, 7)}: não deu para conferir (${answer})`);
    }
  }
  if (refused.length === 0) return { ok: true, message: "" };
  return {
    ok: false,
    message: [
      "neoterm: push recusado. Processo de agente só sobe pelo git o commit aprovado numa revisão do neoterm.",
      ...refused,
      unknown
        ? "O motor do neoterm não confirmou a aprovação; sem confirmação, nada sobe. Tente de novo com o motor no ar."
        : "Peça a revisão com request_review e suba o commit aprovado sem mudar o SHA (merge --ff-only; sem rebase, amend ou squash).",
      "Se a pessoa quiser subir assim mesmo, o push manual dela passa. Não contorne a trava.",
    ].join("\n"),
  };
}

/** O commit em que uma ref local aponta (uma tag anotada vira o commit dela); undefined se não é commit. */
async function commitOf(cwd: string, sha: string): Promise<string | undefined> {
  try {
    const { stdout } = await run("git", ["rev-parse", "--verify", "--quiet", `${sha}^{commit}`], { cwd });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Se o motor diz que o commit foi aprovado: true, false, ou o motivo de não saber. */
async function approved(motor: string, commit: string): Promise<boolean | string> {
  if (!motor) return "este processo não sabe onde está o motor";
  try {
    const response = await fetch(`${motor}/reviews/approved/${commit}`, { signal: AbortSignal.timeout(ASK_TIMEOUT_MS) });
    if (response.status === 200) return true;
    if (response.status === 404) return false;
    return `o motor respondeu ${response.status}`;
  } catch (error) {
    return `o motor não respondeu: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/**
 * Se o git desta máquina roda o hook da trava (hook pela configuração). Confere num repositório
 * temporário, porque fora de um o git não lista os hooks da configuração.
 */
export async function pushGateWorks(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const repo = await mkdtemp(join(tmpdir(), "neoterm-trava-"));
  try {
    await run("git", ["init", "-q", repo], { env });
    const { stdout } = await run("git", ["hook", "list", "pre-push"], { cwd: repo, env: { ...env, ...pushGateEnv(env, "") } });
    return stdout.split("\n").some((line) => line.trim() === GATE_HOOK);
  } catch {
    return false;
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
}
