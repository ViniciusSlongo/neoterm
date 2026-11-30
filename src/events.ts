import { EventEmitter } from "node:events";
import type { SubagentTask } from "./db/schema.ts";
import type { PlanUsage } from "./runner/claude.ts";

/*
 * Tudo o que acontece no motor passa por aqui, e a interface de terminal escuta por `/events`.
 * Um evento diz o que mudou; quem escuta busca de novo o que precisa.
 */

/** Onde algo aconteceu: na conversa com um agente, ou num grupo. */
export type Scope = { kind: "agent"; slug: string } | { kind: "group"; slug: string };

/** O que um agente está fazendo num turno, enquanto faz. */
export type TurnEvent =
  | { type: "start"; agent: string; runId: string }
  | { type: "text"; text: string }
  | { type: "tool"; name: string; detail: string; id?: string; task?: SubagentTask }
  /** Um subagente da resposta em andamento (a ferramenta `id`) avançou ou terminou. */
  | { type: "task"; id: string; task: SubagentTask }
  | { type: "tool_error"; name: string; error: string }
  /** Ele leu uma mensagem mandada no meio do turno: o que já fez foi para a conversa e recomeça. */
  | { type: "flush" }
  | { type: "done"; messageId: string; durationMs: number }
  | { type: "error"; message: string };

export type ChangeKind = "agents" | "groups" | "routines" | "attention" | "messages" | "settings" | "reviews" | "accounts";

export type NeotermEvent =
  | { type: "turn"; scope: Scope; agent: string; event: TurnEvent }
  | { type: "changed"; what: ChangeKind; scope?: Scope }
  /** O uso do plano que chegou num turno, e a conta do Claude em que ele rodou. */
  | { type: "plan_usage"; usage: PlanUsage; account: string };

export class EventBus {
  readonly #emitter = new EventEmitter();

  constructor() {
    this.#emitter.setMaxListeners(200);
  }

  emit(event: NeotermEvent): void {
    this.#emitter.emit("event", event);
  }

  changed(what: ChangeKind, scope?: Scope): void {
    this.emit(scope ? { type: "changed", what, scope } : { type: "changed", what });
  }

  subscribe(listener: (event: NeotermEvent) => void): () => void {
    this.#emitter.on("event", listener);
    return () => this.#emitter.off("event", listener);
  }
}
