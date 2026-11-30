import { lstat, mkdir, readdir, readlink, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { ACCOUNTS_DIR, CLAUDE_BIN, CLAUDE_HOME, readSettings, type Settings } from "./config.ts";
import { capture, type ExtraEnv, interactive, parseClaudeStatus, type ProviderStatus } from "./providers.ts";

/*
 * As contas do Claude (pedido da pessoa em 30/11/2026): entrar com mais de uma e trocar quando o plano
 * de uma acaba, sem perder nada.
 *
 * CADA CONTA É UMA PASTA DE CONFIGURAÇÃO DO CLAUDE CODE. A principal é a de sempre (~/.claude). As
 * outras ficam em ~/.neoterm/accounts/<nome>/, e os turnos rodam nelas com CLAUDE_CONFIG_DIR. O Claude
 * Code guarda o login de cada pasta num item próprio do Keychain ("Claude Code-credentials-<hash da
 * pasta>"): uma conta não apaga a outra, e o neoterm não toca em senha nem em token. O login é o do
 * próprio Claude Code, no navegador.
 *
 * AS SESSÕES SÃO UMA SÓ. A pasta `projects` de cada conta é um link para a da principal: a sessão de
 * um agente (a memória da conversa no Claude) continua em qualquer conta. Conferido em 30/11/2026:
 * uma sessão começada numa pasta de configuração foi retomada por outra que aponta para a mesma pasta
 * de sessões, e o modelo lembrou o que foi dito. Agentes, memórias, notas, skills do time, rotinas e
 * o histórico ficam no neoterm e não dependem da conta.
 *
 * O que muda de uma conta para outra: quem paga os turnos, o cache do Claude (o primeiro turno depois
 * da troca relê o contexto inteiro) e o que a organização da conta define (plugins gerenciados).
 */

export const PRINCIPAL = "principal";
const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;

export class AccountRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AccountRefused";
  }
}

/** Uma conta: o nome e a pasta de configuração do Claude Code dela (null na principal, que usa a de sempre). */
export type Account = { name: string; configDir: string | null };

export const principal: Account = { name: PRINCIPAL, configDir: null };

export function accountDir(name: string): string {
  return join(ACCOUNTS_DIR, name);
}

/** A pasta das sessões da principal, para onde as outras contas apontam. */
export function sharedSessions(): string {
  return join(CLAUDE_HOME, "projects");
}

/** O nome de uma conta nova: letras minúsculas, números e hífen; "principal" é a de sempre. */
export function checkName(name: string): string {
  const trimmed = name.trim();
  if (trimmed === PRINCIPAL) throw new AccountRefused(`"${PRINCIPAL}" é a conta de sempre, que já existe`);
  if (!NAME.test(trimmed)) throw new AccountRefused(`"${name}" não serve de nome: use letras minúsculas, números e hífen, como conta2`);
  return trimmed;
}

/** A principal e as outras, pelo nome. */
export async function listAccounts(): Promise<Account[]> {
  let entries: string[] = [];
  try {
    entries = (await readdir(ACCOUNTS_DIR, { withFileTypes: true })).filter((entry) => entry.isDirectory() && NAME.test(entry.name)).map((entry) => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return [principal, ...entries.sort().map((name) => ({ name, configDir: accountDir(name) }))];
}

export async function findAccount(name: string): Promise<Account | undefined> {
  return (await listAccounts()).find((account) => account.name === name.trim());
}

/**
 * A conta em uso, pela configuração. Se a pasta dela sumiu, a principal, para os turnos não pararem
 * com "sem login".
 */
export async function activeAccount(settings: Pick<Settings, "account">): Promise<Account> {
  if (!settings.account || settings.account === PRINCIPAL) return principal;
  const found = await findAccount(settings.account);
  if (found) return found;
  if (!warned.has(settings.account)) {
    warned.add(settings.account);
    console.error(`conta ${settings.account}: a pasta ${accountDir(settings.account)} sumiu; os turnos rodam na principal`);
  }
  return principal;
}
const warned = new Set<string>();

/**
 * A conta em uso agora, se for outra que não aquela em que um turno rodou: o limite do plano que
 * chegou nesse turno não é da conta em uso, e o que parou pode rodar de novo já, nela. undefined se
 * é a mesma, ou se não se sabe a conta do turno.
 */
export async function switchedSince(turnAccount: string | undefined): Promise<string | undefined> {
  if (!turnAccount) return undefined;
  const active = (await activeAccount(await readSettings())).name;
  return active !== turnAccount ? active : undefined;
}

/** Um turno numa conta bateu no limite do plano, até `until` (a conta pode não se saber). */
export type LimitReached = (account: string | undefined, until: Date) => Promise<void>;

/** O que o ambiente de um processo do Claude Code ganha para rodar numa conta. */
export function accountEnv(account: Account): ExtraEnv {
  return account.configDir ? { CLAUDE_CONFIG_DIR: account.configDir } : {};
}

/**
 * Cria a pasta de uma conta (se ainda não existe), com `projects` apontando para as sessões da
 * principal. Não troca o que já estiver lá com outro conteúdo.
 */
export async function prepareAccount(name: string): Promise<Account> {
  const account = { name: checkName(name), configDir: accountDir(checkName(name)) };
  await mkdir(account.configDir, { recursive: true });
  await mkdir(sharedSessions(), { recursive: true });
  const link = join(account.configDir, "projects");
  let current: string | undefined;
  try {
    const info = await lstat(link);
    if (!info.isSymbolicLink()) throw new AccountRefused(`${link} já existe e não é o link das sessões; o neoterm não mexe nela`);
    current = await readlink(link);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (current === undefined) await symlink(sharedSessions(), link);
  else if (current !== sharedSessions()) throw new AccountRefused(`${link} aponta para ${current}, e não para as sessões da principal (${sharedSessions()})`);
  return account;
}

/** Se a conta tem login, e o plano (o `claude auth status` da pasta dela). */
export async function accountStatus(account: Account): Promise<ProviderStatus> {
  const run = await capture(CLAUDE_BIN, ["auth", "status", "--json"], accountEnv(account));
  if (run.code === null) return { state: "missing" };
  return parseClaudeStatus(run.stdout);
}

/** Sai do login de uma conta (o item dela no Keychain sai junto). Devolve se o Claude Code respondeu bem. */
export async function logoutAccount(account: Account): Promise<boolean> {
  return (await capture(CLAUDE_BIN, ["auth", "logout"], accountEnv(account))).code === 0;
}

/** Quem é a conta: o e-mail e a organização dela, só para comparar. Nunca é guardado nem mostrado. */
async function identityOf(account: Account): Promise<string | undefined> {
  const run = await capture(CLAUDE_BIN, ["auth", "status", "--json"], accountEnv(account));
  try {
    const status = JSON.parse(run.stdout) as { loggedIn?: boolean; email?: string; orgId?: string };
    if (!status.loggedIn || !status.email) return undefined;
    return `${status.email.trim().toLowerCase()}\n${status.orgId ?? ""}`;
  } catch {
    return undefined;
  }
}

/**
 * A outra conta do neoterm que é a mesma desta (o mesmo e-mail na mesma organização), ou undefined.
 * A mesma conta não dá mais espaço: o login repetido é desfeito por quem chama.
 */
export async function sameAs(account: Account): Promise<string | undefined> {
  const mine = await identityOf(account);
  if (!mine) return undefined;
  for (const other of await listAccounts()) {
    if (other.name === account.name) continue;
    if ((await identityOf(other)) === mine) return other.name;
  }
  return undefined;
}

/** Abre o login do Claude Code na pasta da conta, neste terminal. */
export function loginAccount(account: Account): Promise<boolean> {
  return interactive(CLAUDE_BIN, ["auth", "login"], accountEnv(account));
}

/**
 * Sai do login de uma conta (o item dela no Keychain sai junto) e apaga a pasta dela. O rm não segue
 * links: o link das sessões sai, e as sessões compartilhadas ficam (o teste confere). A principal e a
 * conta em uso não saem.
 */
export async function removeAccount(name: string, active: string): Promise<{ loggedOut: boolean }> {
  if (name.trim() === PRINCIPAL) throw new AccountRefused("a conta principal não sai pelo neoterm: ela é o login de sempre do Claude Code");
  const account = await findAccount(name);
  if (!account?.configDir) throw new AccountRefused(`não existe a conta ${name}`);
  if (account.name === active) throw new AccountRefused(`${account.name} está em uso: troque antes com neoterm account use <outra>`);
  const loggedOut = await logoutAccount(account);
  await rm(account.configDir, { recursive: true, force: true });
  return { loggedOut };
}
