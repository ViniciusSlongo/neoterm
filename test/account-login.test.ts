import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it, mock } from "node:test";
import { render } from "ink-testing-library";
import { createElement as h } from "react";
import { CLAUDE_HOME, FAKE_STATE, startNeoterm, type TestNeoterm, waitFor } from "./harness.ts";

const { accountDir } = await import("../src/accounts.ts");
const { ACCOUNTS_DIR } = await import("../src/config.ts");
const { App } = await import("../src/tui/app.ts");
const { httpApi } = await import("../src/tui/api.ts");

/*
 * Entrar com uma conta do Claude pela tela. O Claude falso, com FAKE_LOGIN_WAITS=1, faz o que o login de
 * verdade faz sem terminal: imprime o aviso, o link e "Paste code here if prompted > ", e espera. A volta
 * do navegador é o arquivo browser-returned na pasta da conta (com a identidade de quem entrou, se o
 * teste quiser outra); o código chega pela entrada. Nenhum navegador de verdade abre: o Claude dos
 * testes é o falso, que não chama o `open`.
 */

process.env.FAKE_LOGIN_WAITS = "1";
const MAIN = fileURLToPath(new URL("../src/cli/main.ts", import.meta.url));
let t: TestNeoterm;
/** O que o motor escreveu no log durante o arquivo: nada de e-mail. */
const logged: string[] = [];
const logs = [mock.method(console, "log", (...args: unknown[]) => void logged.push(args.map(String).join(" "))), mock.method(console, "error", (...args: unknown[]) => void logged.push(args.map(String).join(" ")))];
before(async () => {
  t = await startNeoterm();
});
after(async () => {
  for (const log of logs) log.mock.restore();
  await t.close();
  // Uma rede de segurança: um login que ficou vivo (por um defeito) prende o processo deste arquivo,
  // que não terminaria. Morto aqui, o teste que o deixou falha em vez de travar.
  for (const name of readdirSync(ACCOUNTS_DIR)) {
    const file = join(ACCOUNTS_DIR, name, "login.pid");
    if (existsSync(file)) pids.add(Number(readFileSync(file, "utf8")));
  }
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // já saiu
    }
  }
  assert.ok(!logged.some((line) => line.includes("@")), `nada de e-mail no log:\n${logged.join("\n")}`);
});

type View = { name: string; state: string; url: string | null; plan: string | null; duplicateOf: string | null };
type Answer = { status: number; body: { login?: View | null; error?: string } };
/** As respostas do motor, conferidas: nada de e-mail em nenhuma. */
const seen = (answer: Answer): Answer => {
  assert.ok(!JSON.stringify(answer.body).includes("@"), `sem e-mail: ${JSON.stringify(answer.body)}`);
  return answer;
};
const start = async (name: string) => seen(await t.api<Answer["body"]>("/accounts/login", { body: { name } }));
const code = async (text: string) => seen(await t.api<Answer["body"]>("/accounts/login/code", { body: { code: text } }));
const cancel = async () => seen(await t.api<Answer["body"]>("/accounts/login", { method: "DELETE" }));
const view = async () => seen(await t.api<Answer["body"]>("/accounts/login")).body.login!;
const finished = (state: string) => waitFor(async () => (await view()).state === state, 10_000);
/** O navegador volta para o login: a conta entra (com a identidade dada, ou a padrão da pasta). */
const browserReturns = (name: string, identity?: { email: string; orgId: string }) =>
  writeFileSync(join(accountDir(name), "browser-returned"), identity ? JSON.stringify(identity) : "");
/** O pid do processo do login (o Claude falso o escreve na pasta da conta logo que começa). */
const pids = new Set<number>();
const loginPid = async (name: string) => {
  const file = join(accountDir(name), "login.pid");
  await waitFor(() => existsSync(file), 5000);
  const pid = Number(readFileSync(file, "utf8"));
  pids.add(pid);
  return pid;
};
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** A promessa, ou "demorou" se ela não acabar em 5 s: um defeito que segure o login falha o teste em vez de travar o arquivo. */
const within = <T>(promise: Promise<T>) =>
  Promise.race([promise, new Promise<"demorou">((resolve) => setTimeout(() => resolve("demorou"), 5000).unref())]);
const stateOf = (outcome: { state: string } | null | "demorou") => (outcome === "demorou" ? outcome : outcome?.state);
type Account = { name: string; loggedIn: boolean };
const accounts = async () => (await t.api<{ accounts: Account[] }>("/accounts")).body.accounts;
const loggedIn = async (name: string) => (await accounts()).find((account) => account.name === name)?.loggedIn;
const authCalls = () =>
  readFileSync(join(FAKE_STATE, "auth.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { command: string; configDir: string | null });

describe("entrar com uma conta pela tela: o motor", () => {
  it("o login abre e mostra o link; a volta do navegador conecta a conta, que aparece na lista", async () => {
    const started = await start("conta3");
    assert.equal(started.status, 200);
    assert.equal(started.body.login?.state, "waiting");
    assert.match(started.body.login?.url ?? "", /^https:\/\/claude\.example\/oauth\/authorize\?z-\d+$/);
    assert.equal(await loggedIn("conta3"), false, "a pasta foi preparada, ainda sem login");
    assert.ok(alive(await loginPid("conta3")));
    browserReturns("conta3");
    await finished("connected");
    assert.deepEqual(await view(), { name: "conta3", state: "connected", url: started.body.login!.url, plan: "pro", duplicateOf: null });
    assert.equal(await loggedIn("conta3"), true);
    assert.equal(alive(await loginPid("conta3")), false);
  });

  it("o código: errado não conecta; certo conecta", async () => {
    assert.equal((await start("conta4")).body.login?.state, "waiting");
    assert.equal((await code("codigo-errado")).status, 200);
    await finished("failed");
    assert.equal(await loggedIn("conta4"), false);
    assert.equal((await start("conta4")).body.login?.state, "waiting", "dá para tentar de novo");
    await code("codigo-certo");
    await finished("connected");
    assert.equal(await loggedIn("conta4"), true);
    assert.equal((await code("outro")).status, 422, "sem login esperando, o código é recusado");
  });

  it("conta repetida: o login dela é desfeito, e a tela sabe com qual é igual", async () => {
    await start("conta5");
    browserReturns("conta5", { email: "principal@exemplo", orgId: "org-teste" });
    await finished("duplicate");
    assert.deepEqual(await view(), { name: "conta5", state: "duplicate", url: (await view()).url, plan: null, duplicateOf: "principal" });
    assert.equal(await loggedIn("conta5"), false);
    assert.ok(authCalls().some((call) => call.command === "logout" && call.configDir === accountDir("conta5")), "o logout foi na pasta da conta5");
    assert.ok(!authCalls().some((call) => call.command === "logout" && call.configDir === null), "e não na principal");
  });

  it("a mesma pessoa em outra organização é outra conta", async () => {
    await start("conta6");
    browserReturns("conta6", { email: "principal@exemplo", orgId: "outra-org" });
    await finished("connected");
    assert.equal(await loggedIn("conta6"), true);
  });

  it("esc cancela: o processo do login termina; um login por vez; nome inválido e conta já conectada são recusados", async () => {
    await start("conta7");
    const pid = await loginPid("conta7");
    const second = await start("conta8");
    assert.equal(second.status, 422);
    assert.equal(second.body.error, "o login da conta7 ainda está esperando: termine no navegador ou cancele antes");
    // O cancelamento pede para o login parar, e ele para na hora: a resposta não espera o tempo de forçar.
    const asked = Date.now();
    assert.equal((await cancel()).body.login?.state, "cancelled");
    assert.ok(Date.now() - asked < 2000, `o cancelamento levou ${Date.now() - asked} ms`);
    assert.equal(alive(pid), false);
    assert.equal((await view()).state, "cancelled");
    const invalid = await start("Conta 9");
    assert.equal(invalid.status, 422);
    assert.equal(invalid.body.error, '"Conta 9" não serve de nome: use letras minúsculas, números e hífen, como conta2');
    const connected = await start("conta3");
    assert.equal(connected.status, 422);
    assert.equal(connected.body.error, "conta3 já está conectada; para outra conta, use outro nome");
    assert.equal((await start("principal")).status, 422);
  });

  it("dois pedidos ao mesmo tempo: um abre o login; o outro é recusado, sem pasta nem processo", async () => {
    const [a, b] = await Promise.all([start("racea"), start("raceb")]);
    const opened = [a, b].filter((answer) => answer.status === 200);
    const refused = [a, b].filter((answer) => answer.status === 422);
    assert.equal(opened.length, 1, JSON.stringify([a, b]));
    assert.equal(refused.length, 1, JSON.stringify([a, b]));
    const winner = opened[0]!.body.login!.name;
    const loser = winner === "racea" ? "raceb" : "racea";
    assert.equal(refused[0]!.body.error, `o login da ${winner} ainda está esperando: termine no navegador ou cancele antes`);
    assert.equal(existsSync(accountDir(loser)), false, "a pasta do recusado nem foi preparada");
    const pid = await loginPid(winner);
    assert.equal((await cancel()).body.login?.state, "cancelled");
    assert.equal(alive(pid), false);
  });

  it("cancelar, ou parar o motor, enquanto o login começa: ele nem abre, e a trava é solta", async () => {
    // O start marca a trava e espera a pasta da conta; o cancelamento chega nesse meio.
    const starting = within(t.neoterm.logins.start("conta15"));
    const cancelling = within(t.neoterm.logins.cancel());
    assert.equal(stateOf(await starting), "cancelled");
    assert.equal(stateOf(await cancelling), "cancelled");
    assert.deepEqual(await view(), { name: "conta15", state: "cancelled", url: null, plan: null, duplicateOf: null });
    assert.equal(existsSync(join(accountDir("conta15"), "login.pid")), false, "o login não abriu");
    const again = await start("conta15");
    assert.equal(again.body.login?.state, "waiting", "a trava foi solta");
    const pid = await loginPid("conta15");
    await cancel();
    assert.equal(alive(pid), false);

    const other = await startNeoterm();
    const opening = within(other.neoterm.logins.start("conta16"));
    const closing = other.close();
    assert.equal(stateOf(await opening), "cancelled");
    await closing;
    assert.equal(existsSync(join(accountDir("conta16"), "login.pid")), false, "o login não abriu");
  });

  it("o login que passa do teto é cancelado, e o processo termina", async () => {
    // Um motor com o teto de 1,5 s (o de verdade é de 10 min).
    const short = await startNeoterm({ loginLimitMs: 1500 });
    try {
      assert.equal((await short.api<Answer["body"]>("/accounts/login", { body: { name: "conta10" } })).body.login?.state, "waiting");
      const pid = await loginPid("conta10");
      await waitFor(async () => (await short.api<Answer["body"]>("/accounts/login")).body.login?.state === "expired", 10_000);
      await waitFor(() => !alive(pid), 5000);
      assert.equal(await loggedIn("conta10"), false);
    } finally {
      await short.close();
    }
  });

  it("parar o motor encerra o login que espera", async () => {
    const other = await startNeoterm();
    let pid = 0;
    try {
      assert.equal((await other.api<Answer["body"]>("/accounts/login", { body: { name: "conta11" } })).body.login?.state, "waiting");
      pid = await loginPid("conta11");
      assert.ok(alive(pid));
    } finally {
      await other.close();
    }
    await waitFor(() => !alive(pid), 5000);
  });
});

describe("o account add pelo terminal confere a conta repetida", () => {
  it("depois do login, a mesma conta de outra é desfeita, e o comando sai com erro", async () => {
    // A conta que vai entrar é a mesma da principal (o Claude falso lê a identidade da pasta dela).
    mkdirSync(accountDir("contadup"), { recursive: true });
    writeFileSync(join(accountDir("contadup"), "identity.json"), JSON.stringify({ email: "principal@exemplo", orgId: "org-teste" }));
    const port = new URL(t.base).port;
    const result = await new Promise<{ code: number | null; out: string }>((resolve) => {
      // O login pelo terminal não espera: FAKE_LOGIN_WAITS vazio.
      const child = spawn(process.execPath, [MAIN, "account", "add", "contadup"], {
        env: { ...process.env, NO_COLOR: "1", NEOTERM_PORT: port, FAKE_LOGIN_WAITS: "" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
      child.once("close", (exit) => resolve({ code: exit, out }));
    });
    assert.equal(result.code, 1, result.out);
    assert.match(result.out, /✗ Essa é a mesma conta que a principal: desfiz o login da contadup\. Entre com outra conta \(troque de conta no navegador, ou use uma janela anônima\) e rode neoterm account add contadup de novo\./);
    assert.ok(!result.out.includes("@"), "sem e-mail");
    assert.equal(await loggedIn("contadup"), false);
  });
});

describe("entrar com uma conta pela tela: a tela", () => {
  it("n pede o nome; enter abre o login e diz para entrar com a outra conta; a volta do navegador mostra a conta conectada; esc cancela", async () => {
    const ui = render(h(App, { api: httpApi(t.base), cwd: CLAUDE_HOME, readClipboardImage: async () => null }));
    const frame = () => ui.lastFrame() ?? "";
    const press = async (key: string) => {
      ui.stdin.write(key);
      await new Promise((resolve) => setTimeout(resolve, 40));
    };
    // A coluna da direita, numa linha só: uma frase que a tela quebrou em duas é achada inteira.
    const flat = () =>
      frame()
        .split("\n")
        .map((line) => (line.includes("│") ? line.slice(line.indexOf("│") + 1) : line).trim())
        .join(" ")
        .replace(/\s+/g, " ");
    const hay = () => `${frame()}\n${flat()}`;
    const shows = (text: string | RegExp) =>
      waitFor(() => (typeof text === "string" ? hay().includes(text) : text.test(hay())), 8000).catch(() => assert.fail(`não apareceu: ${text}\n---\n${frame()}`));
    try {
      await shows("AGENTES");
      await press("\x1b");
      await press("c");
      await shows("COR DE DESTAQUE");
      // Numa janela baixa, a seção da conta fica abaixo da dobra: descendo até ela, a tela rola.
      for (let step = 0; step < 20; step++) await press("\x1b[B");
      await shows("CONTA DO CLAUDE");
      await shows("←→ troca de conta · n adiciona outra · esc lateral");
      // Um nome inválido: o motivo aparece.
      await press("n");
      await shows("nome da conta nova:");
      for (const char of "Conta X") await press(char);
      await press("\r");
      await shows('"Conta X" não serve de nome');
      // O login de verdade, pela tela.
      await press("n");
      for (const char of "conta12") await press(char);
      await shows("nome da conta nova: conta12");
      await press("\r");
      await shows("Abri o login do Claude no navegador para a conta12.");
      await shows("Entre com a OUTRA conta. Se o navegador já estiver na principal, troque de conta nele ou use uma janela anônima.");
      await shows(/Se o navegador não abriu, abra este link: https:\/\/claude\.example\/oauth\/authorize\?z-\d+/);
      await shows("v cola um código, se a página mostrar um · esc cancela o login");
      browserReturns("conta12");
      await shows("✓ conta12 conectada · plano pro");
      await shows(/▌ principal conta10 conta11 conta12 /);
      // Outro, com código: v, o código, enter.
      await press("n");
      for (const char of "conta13") await press(char);
      await press("\r");
      await shows("Abri o login do Claude no navegador para a conta13.");
      await press("v");
      await shows("código:");
      for (const char of "codigo-certo") await press(char);
      await press("\r");
      await shows("✓ conta13 conectada · plano pro");
      // E um cancelado com esc.
      await press("n");
      for (const char of "conta14") await press(char);
      await press("\r");
      await shows("Abri o login do Claude no navegador para a conta14.");
      const pid = await loginPid("conta14");
      await press("\x1b");
      await shows("login da conta14 cancelado");
      await waitFor(() => !alive(pid), 5000);
      assert.ok(!frame().includes("@"), "nada de e-mail na tela");
    } finally {
      ui.unmount();
    }
  });
});
