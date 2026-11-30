import {
  accountStatus,
  activeAccount,
  checkName,
  findAccount,
  listAccounts,
  loginAccount,
  logoutAccount,
  PRINCIPAL,
  prepareAccount,
  principal,
  removeAccount,
  sameAs,
} from "../accounts.ts";
import type { AccountView } from "../app.ts";
import { readSettings, writeSettings } from "../config.ts";
import type { ProviderStatus } from "../providers.ts";
import { DaemonUnavailable, getJson, request } from "./client.ts";
import { bold, fail, green, muted, ok } from "./style.ts";

/*
 * `neoterm account add|list|use|remove`: as contas do Claude (src/accounts.ts). Entrar numa conta é
 * aqui, no terminal: o login do Claude Code abre o navegador. Trocar e listar pedem ao motor, que
 * sabe o uso do plano de cada conta e solta o que esperava o limite; com o motor desligado, a troca
 * só fica gravada na configuração.
 */

const USAGE = `${bold("neoterm account")} ${muted("· as contas do Claude")}

  neoterm account list                  as contas, a em uso, o plano e o uso de cada uma
  neoterm account add <nome>            entra com mais uma conta (o login abre no navegador)
  neoterm account use <nome>            os próximos turnos rodam nesta conta (principal: a de sempre)
  neoterm account remove <nome>         sai do login da conta e apaga a pasta dela
`;

const planOf = (status: ProviderStatus) => (status.state === "logged-in" && status.plan ? ` · plano ${status.plan}` : "");

export async function accountCommand(args: string[]): Promise<number> {
  const [action, name] = args;
  switch (action) {
    case "list":
    case undefined:
      return list();
    case "add":
      if (!name) break;
      return add(name);
    case "use":
      if (!name) break;
      return use(name);
    case "remove":
      if (!name) break;
      return remove(name);
  }
  console.error(USAGE);
  return 1;
}

async function add(name: string): Promise<number> {
  const account = await prepareAccount(checkName(name));
  let status = await accountStatus(account);
  if (status.state === "missing") {
    console.error(fail("não achei o claude: instale o Claude Code"));
    return 1;
  }
  let opened = false;
  if (status.state !== "logged-in") {
    console.log(muted(`Abrindo o login do Claude para ${account.name}. Entre com a outra conta no navegador.\n`));
    await loginAccount(account);
    opened = true;
    status = await accountStatus(account);
  }
  if (status.state !== "logged-in") {
    console.log(`\n${fail(`${account.name} não conectou.`)} Rode ${bold(`neoterm account add ${account.name}`)} de novo para tentar outra vez.`);
    return 1;
  }
  // A mesma conta de outra já no neoterm não dá mais espaço: o login desta é desfeito.
  const duplicate = opened ? await sameAs(account) : undefined;
  if (duplicate) {
    await logoutAccount(account);
    console.log(
      `\n${fail(`Essa é a mesma conta que a ${duplicate}: desfiz o login da ${account.name}.`)} Entre com outra conta (troque de conta no navegador, ou use uma janela anônima) e rode ${bold(`neoterm account add ${account.name}`)} de novo.`,
    );
    return 1;
  }
  console.log(`\n${ok(`${account.name} conectada${planOf(status)}`)}`);
  console.log(muted(`  Para usar: neoterm account use ${account.name}`));
  return 0;
}

async function list(): Promise<number> {
  let accounts: AccountView[];
  try {
    ({ accounts } = await getJson<{ accounts: AccountView[] }>("/accounts"));
  } catch (error) {
    if (!(error instanceof DaemonUnavailable)) throw error;
    // Sem o motor, sem o uso do plano: só o login e o plano.
    const active = (await activeAccount(await readSettings())).name;
    accounts = await Promise.all(
      (await listAccounts()).map(async (account) => {
        const status = await accountStatus(account);
        return { name: account.name, active: account.name === active, loggedIn: status.state === "logged-in", plan: status.state === "logged-in" ? (status.plan ?? null) : null, usage: null };
      }),
    );
  }
  const width = Math.max(...accounts.map((account) => account.name.length), 9);
  for (const account of accounts) {
    const mark = account.active ? green("●") : muted("○");
    const login = account.loggedIn ? (account.plan ? `plano ${account.plan}` : "com login") : "sem login";
    const usage = account.usage
      ? [account.usage.fiveHour ? `5 h ${Math.round(account.usage.fiveHour.utilization * 100)}%` : "", account.usage.sevenDay ? `semana ${Math.round(account.usage.sevenDay.utilization * 100)}%` : ""].filter(Boolean).join(" · ")
      : "";
    console.log(`${mark} ${account.name.padEnd(width)}  ${muted([login, usage, account.active ? "em uso" : ""].filter(Boolean).join(" · "))}`);
  }
  if (accounts.length === 1) console.log(muted("\nSó a principal. Para entrar com mais uma: neoterm account add <nome>"));
  return 0;
}

async function use(name: string): Promise<number> {
  let view: AccountView;
  try {
    const response = await request("/accounts/use", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }) });
    ({ account: view } = (await response.json()) as { account: AccountView });
  } catch (error) {
    if (!(error instanceof DaemonUnavailable)) throw error;
    // Motor desligado: nada roda, e a troca só fica gravada para quando ele ligar.
    const account = name.trim() === PRINCIPAL ? principal : await findAccount(name);
    if (!account) throw new Error(`não existe a conta ${name}: rode neoterm account add ${name}`);
    const status = await accountStatus(account);
    if (status.state !== "logged-in") throw new Error(`${account.name} está sem login: rode neoterm account add ${account.name}`);
    const { account: _old, ...settings } = await readSettings();
    await writeSettings(account.name === PRINCIPAL ? settings : { ...settings, account: account.name });
    view = { name: account.name, active: true, loggedIn: true, plan: status.plan ?? null, usage: null };
  }
  console.log(ok(`os próximos turnos rodam na conta ${bold(view.name)}${view.plan ? muted(` · plano ${view.plan}`) : ""}`));
  return 0;
}

async function remove(name: string): Promise<number> {
  const active = (await activeAccount(await readSettings())).name;
  const { loggedOut } = await removeAccount(name, active);
  console.log(ok(`${name} removida`));
  if (!loggedOut) console.log(muted("  O logout do Claude Code não respondeu bem; a pasta saiu mesmo assim."));
  return 0;
}
