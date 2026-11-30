import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { type Account, AccountRefused, accountEnv, accountStatus, checkName, findAccount, logoutAccount, prepareAccount, sameAs } from "./accounts.ts";
import { CLAUDE_BIN } from "./config.ts";
import type { EventBus } from "./events.ts";

/*
 * Entrar com uma conta do Claude pela tela de config, sem terminal (pedido da pessoa em 30/11/2026).
 * O motor prepara a pasta da conta e abre nela o login do próprio Claude Code (`claude auth login`, com
 * CLAUDE_CONFIG_DIR), com a entrada e a saída num cano. Conferido em 30/11/2026, no Claude Code 2.1.332:
 * sem terminal, ele imprime "Opening browser to sign in…", o link do login e "Paste code here if
 * prompted > ", abre o navegador sozinho (com `open`) e espera. A volta do navegador chega ao próprio
 * processo (localhost). Se o navegador não conseguir voltar, a página mostra um código, que a pessoa
 * cola na tela e o motor escreve na entrada do login.
 *
 * Um login por vez, com teto de 10 minutos. No fim, a conta nova é conferida: se for a mesma de outra
 * conta do neoterm (o mesmo e-mail na mesma organização), o login dela é desfeito, porque a mesma conta
 * não dá mais espaço. O e-mail só é comparado (src/accounts.ts, sameAs), nunca guardado nem mostrado.
 */

export const LOGIN_LIMIT_MS = 10 * 60_000;
/** Quanto o começo espera o link aparecer na saída do login. */
const URL_WAIT_MS = 15_000;
/** Depois de pedir para o login parar, quanto ele tem para sair antes de ser forçado. */
const KILL_GRACE_MS = 3000;

export type LoginState = "waiting" | "connected" | "duplicate" | "failed" | "expired" | "cancelled";

/** O login de uma conta, como a tela o mostra. Nada de e-mail. */
export type LoginView = {
  name: string;
  state: LoginState;
  /** O link do login, para o caso de o navegador não abrir sozinho. */
  url: string | null;
  plan: string | null;
  /** A conta do neoterm que é a mesma desta (no estado duplicate). */
  duplicateOf: string | null;
};

export class AccountLogins {
  readonly #bus: EventBus;
  readonly #limitMs: number;
  #view: LoginView | null = null;
  /**
   * A conta do login em andamento, do começo do start (antes da primeira espera) até o fim dele estar
   * contado. É a trava de um login por vez: marcada sem espera no meio, dois pedidos juntos não abrem dois.
   */
  #current: string | null = null;
  #child: ChildProcessWithoutNullStreams | null = null;
  /** Quando o login em andamento acabar e o fim dele estiver contado. */
  #done: Promise<void> = Promise.resolve();
  #timer: ReturnType<typeof setTimeout> | undefined;
  /**
   * Por que o login foi encerrado por nós (o motivo vence o código de saída). Pode chegar antes de o
   * processo existir: aí o login nem abre.
   */
  #ending: "cancelled" | "expired" | null = null;

  constructor(bus: EventBus, options: { limitMs?: number } = {}) {
    this.#bus = bus;
    this.#limitMs = options.limitMs ?? LOGIN_LIMIT_MS;
  }

  /** O último login: o que está esperando, ou como o último terminou. */
  view(): LoginView | null {
    return this.#view ? { ...this.#view } : null;
  }

  /** Começa o login de uma conta nova. Volta quando o link aparece (ou o login acaba antes). */
  async start(name: string): Promise<LoginView> {
    if (this.#current) {
      throw new AccountRefused(`o login da ${this.#current} ainda está esperando: termine no navegador ou cancele antes`);
    }
    // A trava, antes da primeira espera: um pedido que chegue durante as esperas abaixo é recusado acima.
    this.#current = name;
    this.#ending = null;
    let finish = () => {};
    this.#done = new Promise((resolve) => (finish = resolve));
    const release = () => {
      this.#current = null;
      finish();
    };
    let account: Account;
    try {
      const existing = await findAccount(checkName(name));
      if (existing && (await accountStatus(existing)).state === "logged-in") {
        throw new AccountRefused(`${existing.name} já está conectada; para outra conta, use outro nome`);
      }
      account = await prepareAccount(name);
    } catch (error) {
      release();
      throw error;
    }
    // Cancelado (ou o motor parou) enquanto a pasta era preparada: o login nem abre.
    if (this.#ending) {
      this.#set({ name: account.name, state: this.#ending, url: null, plan: null, duplicateOf: null });
      release();
      return this.view()!;
    }
    this.#set({ name: account.name, state: "waiting", url: null, plan: null, duplicateOf: null });
    const child = spawn(CLAUDE_BIN, ["auth", "login"], { env: { ...process.env, ...accountEnv(account) }, stdio: ["pipe", "pipe", "pipe"] });
    this.#child = child;
    child.stdin.on("error", () => {});
    let output = "";
    const linked = new Promise<void>((resolve) => {
      const read = (chunk: string) => {
        output += chunk;
        const url = /https:\/\/\S+/.exec(output)?.[0];
        if (url && this.#view && !this.#view.url) {
          this.#set({ ...this.#view, url });
          resolve();
        }
      };
      child.stdout.setEncoding("utf8").on("data", read);
      child.stderr.setEncoding("utf8").on("data", read);
      child.once("close", () => resolve());
      child.once("error", () => resolve());
    });
    let settled = false;
    const ended = (code: number | null) => {
      if (settled) return;
      settled = true;
      void this.#ended(account, code)
        .catch((error: unknown) => {
          console.error(`login da ${account.name}: ${error instanceof Error ? error.message : String(error)}`);
          if (this.#view?.state === "waiting") this.#set({ ...this.#view, state: "failed" });
        })
        .finally(release);
    };
    child.once("close", (code) => ended(code));
    child.once("error", () => ended(null));
    this.#timer = setTimeout(() => this.#stop("expired"), this.#limitMs);
    this.#timer.unref?.();
    await Promise.race([linked, new Promise((resolve) => setTimeout(resolve, URL_WAIT_MS).unref?.())]);
    return this.view()!;
  }

  /** O código que a página do Claude mostrou, quando o navegador não conseguiu voltar sozinho. */
  code(code: string): LoginView {
    if (this.#view?.state !== "waiting" || !this.#child) throw new AccountRefused("não há login esperando um código");
    const text = code.trim();
    if (!text) throw new AccountRefused("cole o código que a página do Claude mostrou");
    this.#child.stdin.write(`${text}\n`);
    return this.view()!;
  }

  /** Cancela o login em andamento e volta quando ele acabou. Sem login em andamento, não faz nada. */
  async cancel(): Promise<LoginView | null> {
    this.#stop("cancelled");
    await this.#done;
    return this.view();
  }

  /** O motor está parando: o login em andamento é encerrado (ou nem abre, se ainda está começando). */
  stop(): void {
    this.#stop("cancelled");
  }

  #stop(reason: "cancelled" | "expired"): void {
    if (!this.#current || this.#ending) return;
    this.#ending = reason;
    // Ainda começando, sem processo: o start vê o motivo e não abre o login.
    const child = this.#child;
    if (!child) return;
    child.kill("SIGTERM");
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }, KILL_GRACE_MS).unref?.();
  }

  /** O processo do login acabou: encerrado por nós, ou terminou (com ou sem login). */
  async #ended(account: Account, code: number | null): Promise<void> {
    clearTimeout(this.#timer);
    this.#child = null;
    const view = this.#view;
    if (!view) return;
    const ending = this.#ending;
    this.#ending = null;
    if (ending) {
      this.#set({ ...view, state: ending });
      return;
    }
    const status = await accountStatus(account);
    if (code !== 0 || status.state !== "logged-in") {
      this.#set({ ...view, state: "failed" });
      return;
    }
    const duplicate = await sameAs(account);
    if (duplicate) {
      await logoutAccount(account);
      this.#set({ ...view, state: "duplicate", duplicateOf: duplicate });
      return;
    }
    this.#set({ ...view, state: "connected", plan: status.plan ?? null });
  }

  #set(view: LoginView): void {
    this.#view = view;
    this.#bus.changed("accounts");
  }
}
