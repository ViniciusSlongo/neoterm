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
  #planUsage: PlanUsage | null = null;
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
    this.resumes = new PlanLimitResumes(this.core, () => this.#planUsage);
    this.groups = new GroupEngine(this.core);
    this.consults = new Consults(this.core, {
      deliver: (delivery) => deliver(this.core, this.groups, delivery),
      planUsage: () => this.#planUsage,
      ...(options.askWaitMs !== undefined ? { waitMs: options.askWaitMs } : {}),
    });
    this.reviews = new Reviews(this.core, {
      deliver: (delivery) => deliver(this.core, this.groups, delivery),
      planUsage: () => this.#planUsage,
      ...(options.reviewTurnMs !== undefined ? { turnLimitMs: options.reviewTurnMs } : {}),
    });
    this.routines = new RoutineRunner(this.core, this.groups);
    this.scheduler = new Scheduler(this.core, this.routines, [this.consults, this.reviews]);
    this.idle = new IdleWatch(this.core, options.idleMs !== undefined ? { idleMs: options.idleMs } : {});
    bus.subscribe((event) => {
      if (event.type === "plan_usage") this.#planUsage = event.usage;
    });
  }

  /** Onde os agentes acham as ferramentas do neoterm, depois que o servidor abriu a porta. */
  setMcpUrl(url: string): void {
    this.#mcpUrl = url;
  }

  async start(): Promise<void> {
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

  state() {
    return buildState(this.core, this.groups, this.#planUsage);
  }

  async dashboard() {
    return buildDashboard(this.core, await this.state(), this.#startedAt);
  }
}
