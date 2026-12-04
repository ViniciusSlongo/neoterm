import { eq } from "drizzle-orm";
import { type AgentDefinition, listAgents } from "../agents/identity.ts";
import { AFTER_COMPACTION_NOTICE, firstTurnSince, loadPersonThread, renderPersonThread } from "../agents/person-thread.ts";
import { buildSystemPrompt, COMPACT_INSTRUCTIONS, type RunMode } from "../agents/prompt.ts";
import { readSettings } from "../config.ts";
import { teamSkills } from "../skills.ts";
import { type Database, errorMessage } from "../db/client.ts";
import { type MessagePart, messages, type RunTrigger, runs, type SubagentTask } from "../db/schema.ts";
import type { EventBus, Scope, TurnEvent } from "../events.ts";
import type { McpHub } from "../mcp/hub.ts";
import type { AgentRow } from "../store/conversations.ts";
import { activeAccount, principal } from "../accounts.ts";
import { AGENT_CONNECTORS, ClaudeError, type ClaudeEvent, type ClaudeTurn, runClaude, SUBAGENT_TOOLS, TurnInput } from "./claude.ts";

export type { TurnEvent } from "../events.ts";

/*
 * Um turno: o Claude Code roda com a identidade e as pastas do agente, e o que ele fez e disse
 * entra na conversa. Serve à conversa com a pessoa, às rotinas, aos retornos e aos grupos; quem
 * chama decide a conversa, o modo e a mensagem de entrada.
 */

/**
 * As pastas do agente que entram com `--add-dir`: ele roda na primeira (num grupo, na pasta do
 * projeto), e as outras vêm junto.
 */
export function extraDirs(agent: AgentDefinition, cwd = agent.workspace): string[] {
  return agent.folders.filter((folder) => folder !== cwd);
}

/** Os outros agentes, que este pode consultar com ask_agent. */
async function colleaguesOf(slug: string): Promise<{ slug: string; title: string }[]> {
  try {
    return (await listAgents()).agents.filter((agent) => agent.slug !== slug).map((agent) => ({ slug: agent.slug, title: agent.title }));
  } catch {
    return [];
  }
}

/** Onde fica a sessão do Claude Code desta conversa: na conversa, ou no membro do grupo. */
export type SessionSlot = { id: string | null; save(id: string): Promise<void> };

export type TurnSpec = {
  agent: AgentDefinition;
  agentRow: AgentRow;
  conversationId: string;
  groupId?: string;
  scope: Scope;
  trigger: RunTrigger;
  mode: RunMode;
  readOnly?: boolean;
  routineId?: string;
  /** 1 quando responde a uma consulta de outro agente (sem consultar outros, sem cadeia). */
  depth?: number;
  prompt: string;
  cwd: string;
  extraSystem?: string;
  session: SessionSlot;
  onEvent?: (event: TurnEvent) => void;
};

/**
 * Como um turno terminou, e a conta do Claude em que ele rodou (src/accounts.ts), para quem acompanha
 * todos (a retomada depois do limite do plano).
 */
export type TurnSettled = { ok: true; account?: string } | { ok: false; error: string; account?: string };

export type TurnOutcome = {
  ok: boolean;
  text: string;
  error?: string;
  runId: string;
  messageId?: string;
  /** Mandadas durante o turno e não lidas (o turno caiu antes): quem chama manda de novo. */
  leftover?: string[];
  /** A conta do Claude em que o turno rodou. */
  account?: string;
};

/**
 * Filas por chave: o agente nunca roda dois turnos na mesma hora, e um grupo fala um de cada vez.
 * `run` com várias chaves pega uma depois da outra e segura a primeira enquanto espera a próxima:
 * quem precisa de duas não usa isso, e espera sem segurar nenhuma (ver #schedule em
 * src/groups/engine.ts).
 */
export class KeyedQueue {
  readonly #tails = new Map<string, Promise<void>>();
  readonly #depth = new Map<string, number>();
  readonly #idle = new Map<string, (() => void)[]>();

  run<T>(keys: readonly string[], work: () => Promise<T>): Promise<T> {
    const [first, ...rest] = keys;
    if (first === undefined) return work();
    return this.#one(first, () => this.run(rest, work));
  }

  /** Quantos trabalhos esperam ou rodam nesta chave. */
  depth(key: string): number {
    return this.#depth.get(key) ?? 0;
  }

  /** Quando a chave fica sem nada rodando nem esperando, sem entrar na fila dela. */
  idle(key: string): Promise<void> {
    if (this.depth(key) === 0) return Promise.resolve();
    return new Promise((resolve) => this.#idle.set(key, [...(this.#idle.get(key) ?? []), resolve]));
  }

  #one<T>(key: string, work: () => Promise<T>): Promise<T> {
    this.#depth.set(key, this.depth(key) + 1);
    const previous = this.#tails.get(key) ?? Promise.resolve();
    const next = previous.then(work);
    const tail = next.then(
      () => {},
      () => {},
    );
    this.#tails.set(key, tail);
    void tail.then(() => {
      const left = this.depth(key) - 1;
      if (left > 0) this.#depth.set(key, left);
      else this.#depth.delete(key);
      if (this.#tails.get(key) === tail) this.#tails.delete(key);
      if (left > 0) return;
      const waiting = this.#idle.get(key) ?? [];
      this.#idle.delete(key);
      for (const resolve of waiting) resolve();
    });
    return next;
  }
}

export class TurnEngine {
  readonly queue = new KeyedQueue();
  readonly #db: Database;
  readonly #bus: EventBus;
  readonly #hub: McpHub | undefined;
  readonly #mcpUrl: () => string | undefined;
  readonly #settled: ((spec: TurnSpec, result: TurnSettled) => Promise<void>) | undefined;
  readonly #running = new Map<string, number>();
  /** A entrada dos turnos de conversa em andamento, por conversa. */
  readonly #inputs = new Map<string, TurnInput>();

  constructor(deps: {
    db: Database;
    bus: EventBus;
    hub?: McpHub;
    mcpUrl?: () => string | undefined;
    /** Depois de todo turno, com a vez do agente ainda na mão. */
    settled?: (spec: TurnSpec, result: TurnSettled) => Promise<void>;
  }) {
    this.#db = deps.db;
    this.#bus = deps.bus;
    this.#hub = deps.hub;
    this.#mcpUrl = deps.mcpUrl ?? (() => undefined);
    this.#settled = deps.settled;
  }

  /**
   * Manda uma mensagem para o turno de conversa em andamento nesta conversa. `false` se não há um
   * (aí ela espera o próximo turno, como sempre).
   */
  inject(conversationId: string, text: string): boolean {
    return this.#inputs.get(conversationId)?.send(text) ?? false;
  }

  /** Os agentes rodando agora. */
  get running(): string[] {
    return [...this.#running.keys()];
  }

  /** Roda um turno. Quem chama segura a fila (`queue.run`) e já gravou a mensagem de entrada. */
  async execute(spec: TurnSpec): Promise<TurnOutcome> {
    const db = this.#db;
    const slug = spec.agent.slug;
    const emit = (event: TurnEvent) => {
      spec.onEvent?.(event);
      this.#bus.emit({ type: "turn", scope: spec.scope, agent: slug, event });
    };
    const [run] = await db
      .insert(runs)
      .values({
        agentId: spec.agentRow.id,
        conversationId: spec.conversationId,
        trigger: spec.trigger,
        status: "running",
        ...(spec.routineId ? { routineId: spec.routineId } : {}),
      })
      .returning({ id: runs.id });
    if (!run) throw new Error("não consegui registrar a execução");

    this.#running.set(slug, (this.#running.get(slug) ?? 0) + 1);
    this.#bus.changed("agents");
    emit({ type: "start", agent: slug, runId: run.id });

    const settings = await readSettings();
    const skills = await teamSkills(settings.skills);
    // A conta em uso agora: o turno inteiro roda nela, mesmo que a pessoa troque no meio.
    const account = await activeAccount(settings);
    const mcpUrl = this.#mcpUrl();
    const token =
      this.#hub && mcpUrl
        ? this.#hub.issue({
            runId: run.id,
            agentId: spec.agentRow.id,
            slug,
            conversationId: spec.conversationId,
            ...(spec.groupId ? { groupId: spec.groupId } : {}),
            mode: spec.mode,
            timeZone: settings.timezone,
            ...(spec.depth ? { depth: spec.depth } : {}),
            ...(spec.readOnly ? { readOnly: true } : {}),
          })
        : undefined;
    const started = Date.now();
    // A entrada fica aberta enquanto ele trabalha (inclusive com subagentes em segundo plano). Só a
    // conversa com a pessoa aceita mensagens novas no meio.
    const input = new TurnInput({ injectable: spec.trigger === "chat" });
    if (input.injectable) this.#inputs.set(spec.conversationId, input);
    const recorder = new TurnRecorder({ db, bus: this.#bus, spec, runId: run.id, emit });
    const effort = spec.agent.effort ?? settings.defaultEffort;
    try {
      // Depois de uma compactação, o que a pessoa disse até ela volta inteiro (src/agents/person-thread.ts).
      const thread = await loadPersonThread(db, { conversationId: spec.conversationId, agentId: spec.agentRow.id, group: Boolean(spec.groupId) });
      // E o primeiro turno depois dela pede para guardar na memória as regras que voltaram no bloco
      // (todo turno de agente no motor tem as ferramentas do neoterm, e com elas o remember).
      const remind =
        thread !== undefined &&
        (await firstTurnSince(db, { conversationId: spec.conversationId, agentId: spec.agentRow.id, since: thread.compactedAt }));
      const base: Omit<ClaudeTurn, "sessionId" | "resume"> = {
        prompt: remind ? `${AFTER_COMPACTION_NOTICE}\n\n${spec.prompt}` : spec.prompt,
        agent: slug,
        cwd: spec.cwd,
        model: spec.agent.model ?? settings.defaultModel,
        // O do AGENT.md; sem ele, o padrão da config; sem os dois, o do Claude Code (sem --effort).
        ...(effort ? { effort } : {}),
        systemPrompt: await buildSystemPrompt(spec.agent, {
          mode: spec.mode,
          now: new Date(),
          timeZone: settings.timezone,
          neotermTools: Boolean(token),
          ...(token && !spec.depth ? { colleagues: await colleaguesOf(slug) } : {}),
          ...(spec.readOnly ? { readOnly: true } : {}),
          ...(spec.extraSystem ? { extra: spec.extraSystem } : {}),
          ...(skills?.mode ? { teamMode: skills.mode } : {}),
          ...(thread ? { personMessages: renderPersonThread(thread, settings.timezone) } : {}),
        }),
        addDirs: extraDirs(spec.agent, spec.cwd),
        ...(skills ? { pluginDirs: [skills.pluginDir] } : {}),
        ...(token && mcpUrl ? { mcp: { url: mcpUrl, token } } : {}),
        // O Linear da conta em uso, para todo agente (src/runner/claude.ts, AGENT_CONNECTORS).
        connectors: AGENT_CONNECTORS,
        // O que o resumo guarda quando o Claude Code compacta: vai pelo hook PreCompact.
        compactInstructions: COMPACT_INSTRUCTIONS,
        input,
        account,
      };
      const fresh = () => crypto.randomUUID();
      if (spec.session.id) {
        try {
          await this.#stream({ ...base, sessionId: spec.session.id, resume: true }, recorder, input);
        } catch (error) {
          // A sessão guardada sumiu (alguém apagou o histórico do Claude Code): começa outra.
          if (!(error instanceof ClaudeError && !error.started)) throw error;
          const id = fresh();
          await spec.session.save(id);
          await this.#stream({ ...base, sessionId: id, resume: false }, recorder, input);
        }
      } else {
        const id = fresh();
        await spec.session.save(id);
        await this.#stream({ ...base, sessionId: id, resume: false }, recorder, input);
      }
      // O que ele fez depois da última resposta (o processo terminou sem fechar a fala).
      await recorder.saveResponse();
      await recorder.end();
      const last = recorder.responses.at(-1);
      const durationMs = Date.now() - started;
      await db.update(runs).set({ status: "succeeded", durationMs, finishedAt: new Date() }).where(eq(runs.id, run.id));
      await this.#afterTurn(spec, { ok: true, account: account.name });
      emit({ type: "done", messageId: last?.messageId ?? "", durationMs });
      return { ok: true, text: last?.text ?? "", runId: run.id, account: account.name, ...(last ? { messageId: last.messageId } : {}) };
    } catch (error) {
      const reason = errorMessage(error);
      await db
        .update(runs)
        .set({ status: "failed", error: reason, durationMs: Date.now() - started, finishedAt: new Date() })
        .where(eq(runs.id, run.id));
      await recorder.saveResponse().catch(() => {});
      await recorder.end().catch(() => {});
      // Depois da resposta gravada: o aviso de uma retomada entra na conversa depois do que ele disse.
      await this.#afterTurn(spec, { ok: false, error: reason, account: account.name });
      emit({ type: "error", message: reason });
      const leftover = input.close();
      return { ok: false, text: recorder.responses.at(-1)?.text ?? "", error: reason, runId: run.id, account: account.name, ...(leftover.length ? { leftover } : {}) };
    } finally {
      input.close();
      if (this.#inputs.get(spec.conversationId) === input) this.#inputs.delete(spec.conversationId);
      if (token) this.#hub?.revoke(token);
      const left = (this.#running.get(slug) ?? 1) - 1;
      if (left > 0) this.#running.set(slug, left);
      else this.#running.delete(slug);
      this.#bus.changed("agents");
    }
  }

  /** Avisa quem acompanha todos os turnos; um erro ali não muda o resultado deste. */
  async #afterTurn(spec: TurnSpec, result: TurnSettled): Promise<void> {
    try {
      await this.#settled?.(spec, result);
    } catch (error) {
      console.error(`depois do turno de ${spec.agent.slug}: ${errorMessage(error)}`);
    }
  }

  /**
   * Roda o Claude Code até ele sair, passando o que ele faz para o `recorder`. Cada vez que o agente
   * termina de falar, a resposta vira uma mensagem. Ele está parado (sem subagente rodando nem
   * mensagem na fila): a entrada fecha e o processo sai.
   */
  async #stream(turn: ClaudeTurn, recorder: TurnRecorder, input: TurnInput): Promise<void> {
    const settler = new TurnSettler(input);
    try {
      for await (const event of runClaude(turn)) {
        switch (event.type) {
          case "init":
            await recorder.onInit();
            break;
          case "text":
            recorder.onText(event);
            break;
          case "tool":
            recorder.onTool(event);
            break;
          case "tool_result":
            recorder.onToolResult(event);
            break;
          case "task":
            recorder.onTask(event);
            break;
          case "plan_usage":
            this.#bus.emit({ type: "plan_usage", usage: event.usage, account: (turn.account ?? principal).name });
            break;
          case "compacted":
            recorder.compacted();
            break;
          case "injected":
            await recorder.onInjected(event.text);
            break;
          case "result":
            if (!event.ok) throw new Error(event.text || "o Claude não terminou a resposta");
            await recorder.saveResponse(event.text, event.context);
            break;
        }
        settler.see(event);
      }
    } finally {
      settler.dispose();
    }
  }
}

/**
 * Quando um turno acabou: o agente está parado (respondeu), sem mensagem na fila e sem subagente
 * rodando. Aí a entrada fecha e o Claude Code sai. Quem roda um turno passa cada evento por aqui,
 * depois de tratá-lo.
 */
export class TurnSettler {
  readonly #input: TurnInput;
  #idle = false;
  #queued = 0;
  // Se alguma mensagem já teve resposta. Ao retomar uma sessão, o Claude Code pode antes tratar o
  // aviso de um subagente que morreu com o processo anterior, num turno interno que também termina
  // num resultado; esse resultado não responde a ninguém, e o turno não acaba nele.
  #answered = false;
  // Os subagentes rodando, pelo id da tarefa. Pega também os retomados com SendMessage, cujos eventos
  // vêm com o id do SendMessage, e não com o de um Agent deste turno.
  readonly #agents = new Set<string>();
  // Um subagente terminou com o agente parado: o Claude Code acorda o agente para continuar. Se não
  // acordar em 2 minutos, acabou.
  #wake: ReturnType<typeof setTimeout> | undefined;

  constructor(input: TurnInput) {
    this.#input = input;
  }

  see(event: ClaudeEvent): void {
    switch (event.type) {
      case "init":
        this.#clearWake();
        this.#idle = false;
        break;
      case "injected":
        this.#idle = false;
        break;
      case "task": {
        const before = this.#agents.size;
        if (event.taskId && event.phase === "started" && event.taskType === "local_agent") this.#agents.add(event.taskId);
        if (event.taskId && event.phase === "done") this.#agents.delete(event.taskId);
        if (this.#idle && before > 0 && this.#agents.size === 0) {
          this.#clearWake();
          this.#wake = setTimeout(() => this.#answered && this.#input.finish(), FOLLOW_UP_WAIT_MS);
        }
        break;
      }
      case "result":
        if (!event.ok) break;
        if (!event.internal) this.#answered = true;
        this.#idle = true;
        this.#queued = event.queued ?? 0;
        if (this.#answered && this.#input.pending.length === 0 && this.#queued === 0 && this.#agents.size === 0) this.#input.finish();
        break;
    }
  }

  dispose(): void {
    this.#clearWake();
  }

  #clearWake(): void {
    if (this.#wake) clearTimeout(this.#wake);
    this.#wake = undefined;
  }
}

/** Depois que o último subagente termina com o agente parado, quanto se espera ele voltar a falar. */
const FOLLOW_UP_WAIT_MS = 2 * 60_000;

type ToolPart = Extract<MessagePart, { type: "tool" }>;

/**
 * O que o agente faz num processo do Claude Code: as respostas (uma por vez que ele termina de
 * falar), as ferramentas e os subagentes. As ações dos subagentes não entram na resposta: contam no
 * subagente, que segue atualizado no banco mesmo depois que a resposta dele foi guardada.
 */
class TurnRecorder {
  /** A resposta em andamento. */
  parts: MessagePart[] = [];
  /** As respostas guardadas, na ordem. */
  readonly responses: { messageId: string; text: string }[] = [];
  readonly #db: Database;
  readonly #bus: EventBus;
  readonly #spec: TurnSpec;
  readonly #runId: string;
  readonly #emit: (event: TurnEvent) => void;
  /** As ferramentas da resposta em andamento, pelo id. */
  readonly #tools = new Map<string, ToolPart>();
  /** Os subagentes, pelo id da ferramenta Agent que os lançou. */
  readonly #tasks = new Map<string, { part: ToolPart; messageId?: string }>();
  /** Subagentes lançados por subagentes: contam no de cima. */
  readonly #nested = new Map<string, string>();
  /** As partes de cada resposta guardada, para atualizar os subagentes dela. */
  readonly #saved = new Map<string, MessagePart[]>();
  readonly #dirty = new Set<string>();
  #flushing: ReturnType<typeof setTimeout> | undefined;
  #compacted = false;
  #sawInit = false;

  constructor(options: { db: Database; bus: EventBus; spec: TurnSpec; runId: string; emit: (event: TurnEvent) => void }) {
    this.#db = options.db;
    this.#bus = options.bus;
    this.#spec = options.spec;
    this.#runId = options.runId;
    this.#emit = options.emit;
  }

  /** Um turno novo dele começou (o Claude Code o acordou): o que sobrou da fala anterior é uma resposta. */
  async onInit(): Promise<void> {
    if (this.#sawInit) await this.saveResponse();
    this.#sawInit = true;
  }

  onText(event: { text: string; parent?: string }): void {
    if (event.parent) {
      // A fala de um subagente não é a resposta do agente.
      const top = this.#top(event.parent);
      if (top) this.#update(top, (task) => ({ ...task, last: firstLine(event.text) }));
      return;
    }
    this.parts.push({ type: "text", text: event.text });
    this.#emit({ type: "text", text: event.text });
  }

  onTool(event: { id: string; name: string; detail: string; parent?: string; background?: boolean }): void {
    if (event.parent) {
      const top = this.#top(event.parent);
      if (!top) return;
      if (SUBAGENT_TOOLS.has(event.name)) this.#nested.set(event.id, top);
      this.#update(top, (task) => ({ ...task, actions: task.actions + 1, last: event.detail ? `${event.name} ${event.detail}` : event.name }));
      return;
    }
    const part: ToolPart = { type: "tool", id: event.id, name: event.name, detail: event.detail };
    if (SUBAGENT_TOOLS.has(event.name)) {
      part.task = { status: "running", actions: 0, ...(event.background ? { background: true } : {}) };
      this.#tasks.set(event.id, { part });
    }
    this.#tools.set(event.id, part);
    this.parts.push(part);
    this.#emit({ type: "tool", id: event.id, name: part.name, detail: part.detail, ...(part.task ? { task: { ...part.task } } : {}) });
  }

  onToolResult(event: { id: string; error?: string; parent?: string }): void {
    if (event.parent) return;
    const part = this.#tools.get(event.id);
    if (part && event.error) {
      part.error = event.error;
      this.#emit({ type: "tool_error", name: part.name, error: event.error });
    }
    // Um subagente que não é de segundo plano termina quando a ferramenta devolve.
    const task = this.#tasks.get(event.id)?.part.task;
    if (!task || task.status !== "running") return;
    if (event.error) this.#update(event.id, (current) => ({ ...current, status: "failed" }));
    else if (!task.background) this.#update(event.id, (current) => ({ ...current, status: "completed" }));
  }

  onTask(event: { phase: "started" | "progress" | "done"; toolUseId: string; description?: string; status?: string; summary?: string }): void {
    // Só os subagentes do agente; as tarefas de dentro deles (e os comandos longos) não contam.
    if (!this.#tasks.has(event.toolUseId)) return;
    if (event.phase === "started") return this.#update(event.toolUseId, (task) => ({ ...task, status: "running", background: true }));
    if (event.phase === "progress") return this.#update(event.toolUseId, (task) => (event.description ? { ...task, last: event.description } : task));
    const status = event.status === "completed" ? "completed" : event.status === "failed" ? "failed" : "stopped";
    this.#update(event.toolUseId, (task) => ({ ...task, status, ...(event.summary ? { summary: event.summary } : {}) }));
  }

  compacted(): void {
    this.#compacted = true;
  }

  /** Ele leu uma mensagem mandada no meio: o que fez até aqui vira uma resposta, e a mensagem entra depois. */
  async onInjected(text: string): Promise<void> {
    await this.saveResponse();
    await this.#db.insert(messages).values({ conversationId: this.#spec.conversationId, author: "person", text });
    this.#bus.changed("messages", this.#spec.scope);
    this.#emit({ type: "flush" });
  }

  /** Guarda a resposta em andamento (uma fala vazia, como a de um aviso interno, não vira mensagem). */
  async saveResponse(resultText?: string, context?: { used: number; window: number }): Promise<void> {
    const text = resultText?.trim() ? resultText : lastText(this.parts);
    if (this.parts.length === 0 && !text) return;
    const spec = this.#spec;
    if (this.#compacted) {
      this.#compacted = false;
      await this.#db.insert(messages).values({
        conversationId: spec.conversationId,
        author: "system",
        // De quem é a compactação: num grupo, cada agente tem a sessão dele (src/agents/person-thread.ts).
        agentId: spec.agentRow.id,
        text: `${spec.agent.slug} compactou o contexto da conversa para continuar (o histórico na tela continua; ele guarda um resumo).`,
        meta: { notice: "compacted" },
      });
    }
    const parts = this.parts;
    this.parts = [];
    this.#tools.clear();
    const [message] = await this.#db
      .insert(messages)
      .values({
        conversationId: spec.conversationId,
        runId: this.#runId,
        author: "agent",
        agentId: spec.agentRow.id,
        text,
        parts,
        meta: { ...(spec.routineId ? { routineId: spec.routineId } : {}), ...(context ? { context } : {}) },
      })
      .returning({ id: messages.id });
    if (!message) return;
    this.#saved.set(message.id, parts);
    for (const entry of this.#tasks.values()) if (parts.includes(entry.part)) entry.messageId = message.id;
    this.responses.push({ messageId: message.id, text });
    this.#bus.changed("messages", spec.scope);
    this.#emit({ type: "flush" });
  }

  /** O processo acabou: subagente que ainda "rodava" parou junto. Grava o que falta. */
  async end(): Promise<void> {
    for (const [id, entry] of this.#tasks) {
      if (entry.part.task?.status === "running") this.#update(id, (task) => ({ ...task, status: "stopped" }));
    }
    await this.#flush();
  }

  /** O subagente de cima de um id (o próprio, ou o que lançou um subagente de dentro). */
  #top(id: string): string | undefined {
    if (this.#tasks.has(id)) return id;
    return this.#nested.get(id);
  }

  #update(id: string, change: (task: SubagentTask) => SubagentTask): void {
    const entry = this.#tasks.get(id);
    if (!entry?.part.task) return;
    entry.part.task = change(entry.part.task);
    if (entry.messageId) {
      // Já guardado: atualiza a mensagem no banco, juntando as mudanças de meio segundo.
      this.#dirty.add(entry.messageId);
      this.#flushing ??= setTimeout(() => void this.#flush(), 500);
    } else {
      this.#emit({ type: "task", id, task: { ...entry.part.task } });
    }
  }

  async #flush(): Promise<void> {
    if (this.#flushing) clearTimeout(this.#flushing);
    this.#flushing = undefined;
    const ids = [...this.#dirty];
    this.#dirty.clear();
    for (const id of ids) {
      const parts = this.#saved.get(id);
      if (parts) await this.#db.update(messages).set({ parts }).where(eq(messages.id, id));
    }
    if (ids.length > 0) this.#bus.changed("messages", this.#spec.scope);
  }
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0]?.trim() ?? "";
}

export function lastText(parts: MessagePart[]): string {
  for (let index = parts.length - 1; index >= 0; index--) {
    const part = parts[index];
    if (part?.type === "text") return part.text;
  }
  return "";
}
