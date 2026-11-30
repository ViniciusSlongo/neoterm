import { Consults } from "./agents/ask.ts";
import { deliver } from "./agents/deliver.ts";
import { chatWithAgent } from "./agents/chat.ts";
import type { Core } from "./core.ts";
import { connect } from "./db/client.ts";
import { EventBus, type TurnEvent } from "./events.ts";
import { GroupEngine } from "./groups/engine.ts";
import { McpHub } from "./mcp/hub.ts";
import { neotermTools } from "./mcp/tools.ts";
import type { PlanUsage } from "./runner/claude.ts";
import { AccountRefused, accountStatus, activeAccount, findAccount, listAccounts, PRINCIPAL, principal } from "./accounts.ts";
import { readSettings, writeSettings } from "./config.ts";
import { errorMessage } from "./db/client.ts";
import { RoutineRunner } from "./routines/runner.ts";
import { Reviews } from "./review/reviews.ts";
import { PlanLimitResumes } from "./routines/resume.ts";
import { closeInterruptedWork, Scheduler } from "./routines/scheduler.ts";
import { TurnEngine } from "./runner/turn.ts";
import { buildDashboard } from "./dashboard.ts";
import { raiseAttention, resolveAttentionOf } from "./attention.ts";
import { pushGateWorks } from "./runner/push-gate.ts";
import { IdleWatch } from "./idle.ts";
import { buildState } from "./state.ts";

/** Uma conta do Claude como a interface e o CLI a mostram. */
export type AccountView = { name: string; active: boolean; loggedIn: boolean; plan: string | null; usage: PlanUsage | null };

/** O motor inteiro, montado sobre um banco. O servidor HTTP e os testes usam isto. */
export class Neoterm {
  readonly core: Core;
  readonly hub: McpHub;
  readonly groups: GroupEngine;
  readonly consults: Consults;
  readonly reviews: Reviews;
  readonly resumes: PlanLimitResumes;
  readonly routines: RoutineRunner;
  readonly scheduler: Scheduler;
  readonly idle: IdleWatch;
  #mcpUrl: string | undefined;
  /** O uso do plano de cada conta do Claude, como o último turno nela informou. */
  readonly #usage = new Map<string, PlanUsage>();
  /** A conta em uso (src/accounts.ts), lida da configuração ao ligar, a cada estado e a cada troca. */
  #active = PRINCIPAL;
  readonly #startedAt = new Date();

  constructor(
    db: ReturnType<typeof connect>["db"],
    options: { now?: () => Date; askWaitMs?: number; idleMs?: number; reviewTurnMs?: number } = {},
  ) {
    const bus = new EventBus();
    const now = options.now ?? (() => new Date());
    this.hub = new McpHub(
      neotermTools({
        db,
        bus,
        now,
        ask: (caller, to, question) => this.consults.ask(caller, to, question),
        review: (caller, input) => this.reviews.request(caller, input),
      }),
    );
    const engine = new TurnEngine({
      db,
      bus,
      hub: this.hub,
      mcpUrl: () => this.#mcpUrl,
      settled: (spec, result) => this.resumes.settled(spec, result),
    });
    this.core = { db, bus, engine, now };
    this.resumes = new PlanLimitResumes(this.core, () => this.#planUsage());
    this.groups = new GroupEngine(this.core);
    this.consults = new Consults(this.core, {
      deliver: (delivery) => deliver(this.core, this.groups, delivery),
      planUsage: () => this.#planUsage(),
      ...(options.askWaitMs !== undefined ? { waitMs: options.askWaitMs } : {}),
    });
    this.reviews = new Reviews(this.core, {
      deliver: (delivery) => deliver(this.core, this.groups, delivery),
      planUsage: () => this.#planUsage(),
      ...(options.reviewTurnMs !== undefined ? { turnLimitMs: options.reviewTurnMs } : {}),
    });
    this.routines = new RoutineRunner(this.core, this.groups);
    this.scheduler = new Scheduler(this.core, this.routines, [this.consults, this.reviews]);
    this.idle = new IdleWatch(this.core, options.idleMs !== undefined ? { idleMs: options.idleMs } : {});
    bus.subscribe((event) => {
      if (event.type === "plan_usage") this.#usage.set(event.account, event.usage);
    });
  }

  /** Onde os agentes acham as ferramentas do neoterm, depois que o servidor abriu a porta. */
  setMcpUrl(url: string): void {
    this.#mcpUrl = url;
  }

  /** O uso do plano da conta em uso: é por ele que se sabe quando ela renova. */
  #planUsage(): PlanUsage | null {
    return this.#usage.get(this.#active) ?? null;
  }

  /** As contas do Claude: a em uso, o login, o plano e o uso de cada uma. */
  async accounts(): Promise<AccountView[]> {
    const active = await this.#readActive();
    return Promise.all(
      (await listAccounts()).map(async (account) => {
        const status = await accountStatus(account);
        return {
          name: account.name,
          active: account.name === active.name,
          loggedIn: status.state === "logged-in",
          plan: status.state === "logged-in" ? (status.plan ?? null) : null,
          usage: this.#usage.get(account.name) ?? null,
        };
      }),
    );
  }

  /**
   * Troca a conta do Claude. Vale para todo turno que começa depois (o que já roda termina na conta
   * dele), e fica na configuração. O que esperava a renovação do plano da conta anterior roda agora,
   * na nova: as retomadas, as consultas e as revisões.
   */
  async useAccount(name: string): Promise<AccountView> {
    const account = name.trim() === PRINCIPAL ? principal : await findAccount(name);
    if (!account) throw new AccountRefused(`não existe a conta ${name}: rode neoterm account add ${name} num terminal`);
    const status = await accountStatus(account);
    if (status.state !== "logged-in") throw new AccountRefused(`${account.name} está sem login: rode neoterm account add ${account.name} num terminal`);
    const before = await this.#readActive();
    const { account: _old, ...settings } = await readSettings();
    await writeSettings(account.name === PRINCIPAL ? settings : { ...settings, account: account.name });
    this.#active = account.name;
    this.core.bus.changed("settings");
    if (before.name !== account.name) {
      await this.resumes.retryNow();
      await this.consults.retryNow();
      await this.reviews.retryNow();
      void this.scheduler.tick().catch((error: unknown) => console.error(`troca de conta: ${errorMessage(error)}`));
    }
    return { name: account.name, active: true, loggedIn: true, plan: status.state === "logged-in" ? (status.plan ?? null) : null, usage: this.#usage.get(account.name) ?? null };
  }

  async #readActive() {
    const account = await activeAccount(await readSettings());
    this.#active = account.name;
    return account;
  }

  async start(): Promise<void> {
    await this.#readActive();
    await this.checkPushGate();
    await closeInterruptedWork(this.core);
    await this.consults.recover();
    await this.reviews.recover();
    this.scheduler.start();
    this.idle.start();
  }

  /**
   * Ao ligar: se o git desta máquina não roda o hook da trava de push, os agentes sobem sem revisão
   * aprovada, e a pessoa precisa saber. `works` é a conferência (os testes trocam).
   */
  async checkPushGate(works: () => Promise<boolean> = pushGateWorks): Promise<void> {
    const { db, bus } = this.core;
    if (await works()) {
      await resolveAttentionOf(db, bus, { kind: "push_gate_off" });
      return;
    }
    const text =
      "A trava de push dos agentes não está valendo: o git desta máquina não roda hooks pela configuração (hook.<nome>.event). Enquanto isso, os agentes conseguem subir commit sem revisão aprovada. Atualize o git e reinicie o motor.";
    console.error(text);
    await raiseAttention(db, bus, { kind: "push_gate_off", text });
  }

  stop(): void {
    this.consults.stop();
    this.reviews.stop();
    this.scheduler.stop();
    this.idle.stop();
  }

  chat(slug: string, text: string, onEvent?: (event: TurnEvent) => void) {
    return chatWithAgent(this.core, slug, text, onEvent);
  }

  async state() {
    const active = await this.#readActive();
    return buildState(this.core, this.groups, this.#planUsage(), { name: active.name, count: (await listAccounts()).length });
  }

  async dashboard() {
    return buildDashboard(this.core, await this.state(), this.#startedAt);
  }
}
