import { spawn } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { createHash } from "node:crypto";
import { CLAUDE_BIN, NEOTERM_HOME } from "../config.ts";
import { type Account, accountEnv } from "../accounts.ts";
import { pushGateEnv, shellQuote } from "./push-gate.ts";

/*
 * Um turno de um agente é uma execução do Claude Code oficial em modo não interativo (`claude -p`),
 * com o login que a pessoa já fez nele. O neoterm nunca toca em senha ou token.
 *
 * SEM PERMISSÕES: os agentes rodam com `--dangerously-skip-permissions`, como a pessoa rodaria o
 * Claude Code. Têm todas as ferramentas e nada pede confirmação. O escopo são as pastas: ele roda
 * na primeira, as outras entram com `--add-dir`, e o prompt diz para trabalhar só nelas.
 */

export type ClaudeTurn = {
  prompt: string;
  cwd: string;
  model: string;
  /** O esforço de raciocínio (--effort); sem isto, o padrão do Claude Code. */
  effort?: string;
  systemPrompt: string;
  addDirs: readonly string[];
  /** Plugins do Claude Code para este turno (--plugin-dir): as skills do time. */
  pluginDirs?: readonly string[];
  sessionId: string;
  /** Continuar a sessão `sessionId` em vez de começá-la. */
  resume: boolean;
  /**
   * O agente: vai no ambiente como NEOTERM_AGENT, e tudo o que ele rodar herda. É assim que o
   * neoterm acha depois os processos que ele deixou rodando, mesmo órfãos.
   */
  agent?: string;
  /** Mensagens novas durante o turno (a conversa com a pessoa): ele as lê no próximo passo. */
  input?: TurnInput;
  /** A conta do Claude que paga o turno (src/accounts.ts); sem isto, a principal. */
  account?: Account;
  /** O servidor MCP do neoterm e a chave desta execução. */
  mcp?: { url: string; token: string };
  /**
   * Os conectores da conta do Claude (claude.ai) que entram no turno, pelo endereço (AGENT_CONNECTORS).
   * Sem isto, nenhum: só os servidores do --mcp-config (o do neoterm), como no revisor.
   */
  connectors?: readonly string[];
  /**
   * O que o resumo da compactação guarda (COMPACT_INSTRUCTIONS, src/agents/prompt.ts): vai pelo hook
   * PreCompact (compactHook). Sem isto (o revisor), nenhum hook do neoterm.
   */
  compactInstructions?: string;
  signal?: AbortSignal;
};

/** A variável de ambiente que marca os processos de um agente: `<agente>@<instância>`. */
export const AGENT_ENV = "NEOTERM_AGENT";

/**
 * Esta instância do neoterm (pela pasta dele), para dois neoterm na mesma máquina, ou os testes,
 * não verem os processos um do outro.
 */
export const INSTANCE = createHash("sha256").update(NEOTERM_HOME).digest("hex").slice(0, 8);

export function agentMarker(slug: string): string {
  return `${slug}@${INSTANCE}`;
}

/**
 * O ambiente de um processo de agente: a marca dele e a trava de push (src/runner/push-gate.ts), que
 * pergunta ao motor no mesmo endereço das ferramentas do neoterm. Sem elas (o revisor), o endereço
 * fica vazio e nada sobe.
 */
function agentEnv(agent: string, mcp: ClaudeTurn["mcp"]): NodeJS.ProcessEnv {
  return { ...process.env, [AGENT_ENV]: agentMarker(agent), ...pushGateEnv(process.env, mcp ? new URL(mcp.url).origin : "") };
}

/**
 * As variáveis do Claude Code que mudariam a compactação dos agentes. A janela passa por cima do
 * --autocompact (medido no 2.1.335: com 1000000, o ponto vai a 967 mil), e DISABLE_AUTO_COMPACT a
 * desliga, até a conversa não caber mais. Quem decide a compactação é o --autocompact.
 */
export const COMPACTION_ENV = ["CLAUDE_CODE_AUTO_COMPACT_WINDOW", "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE", "DISABLE_AUTO_COMPACT", "DISABLE_COMPACT"];

/** O ambiente do processo: o do motor, com a marca do agente e a pasta da conta, e sem COMPACTION_ENV. */
export function turnEnv(turn: Pick<ClaudeTurn, "agent" | "account" | "mcp">): NodeJS.ProcessEnv {
  const env = { ...(turn.agent ? agentEnv(turn.agent, turn.mcp) : process.env), ...(turn.account ? accountEnv(turn.account) : {}) };
  for (const name of COMPACTION_ENV) delete env[name];
  return env;
}

/** O nome com que as ferramentas do neoterm aparecem para o agente: mcp__neoterm__<nome>. */
export const MCP_SERVER_NAME = "neoterm";

/*
 * OS CONECTORES DA CONTA DO CLAUDE NOS AGENTES: SÓ O LINEAR, PARA LER, CRIAR E EDITAR (pedido da
 * pessoa em 02/12/2026: "todos" os agentes; "ler criar e editar"). Os outros conectores da conta
 * (Gmail, Drive, Agenda…), os servidores MCP do Claude Code pessoal e os .mcp.json das pastas ficam
 * de fora, inclusive um conector que a pessoa conectar depois.
 *
 * Conferido em 02/12/2026, no Claude Code 2.1.334, num `claude -p` com estas opções:
 * - com --strict-mcp-config, só entram os servidores do --mcp-config; nenhum conector da conta;
 * - sem ele, entram todos os conectores da conta;
 * - a lista de servidores permitidos (allowedMcpServers, em --settings) deixa entrar só os que casam:
 *   o do neoterm, pelo endereço exato, e o Linear, por https://mcp.linear.app/*. Conector da conta
 *   não casa pelo nome. Com um endereço na lista, o servidor do neoterm também precisa casar pelo
 *   endereço (pelo nome, ele foi barrado);
 * - --disallowedTools aceita * no meio do nome e tira as ferramentas do turno (ToolSearch não as acha);
 * - os servidores do Claude Code pessoal (escopos user e local do .claude.json) não entram, pelo
 *   --setting-sources project;
 * - os .mcp.json da pasta do turno e das de cima entram, mesmo sem aprovação, e um com o endereço do
 *   Linear casa com a lista. disabledMcpjsonServers os tira, pelo nome (não aceita *), e vence a
 *   aprovação da pasta (enableAllProjectMcpServers, enabledMcpjsonServers): folderMcpServers. O de uma
 *   pasta do --add-dir não entra. Um .mcp.json quebrado não derruba o turno.
 * Vale a conta em uso: um conector que pede autenticação nela só não entra, e o turno segue.
 * O Claude Code avisa no stderr os conectores barrados (stderrNoise).
 *
 * Limite: a lista da pasta se soma a esta. Uma pasta com allowedMcpServers no .claude/settings.json
 * deixa entrar outros conectores da conta (conferido: com https://*, entraram também Claude Data,
 * Claude Docs e Meetings). Fica assim porque a configuração da pasta já vale inteira, hooks inclusive.
 * Os .mcp.json, não: eles saem sempre.
 */
export const AGENT_CONNECTORS = ["https://mcp.linear.app/*"] as const;

/**
 * O que os agentes não fazem nos conectores, mesmo com as ferramentas lá:
 * - apagar (o pedido foi ler, criar e editar), inclusive o que o Linear criar depois;
 * - mesclar, aprovar, comentar ou mudar código em revisão (os diffs do Linear): passaria por fora da
 *   revisão e da trava de push do neoterm, que só sobem o commit aprovado. Ler diffs continua;
 * - mudar quem tem acesso (compartilhar) e marcar as notificações da caixa de entrada da pessoa: a
 *   pessoa decidiu manter fora (02/12/2026).
 */
export const DENIED_CONNECTOR_TOOLS = [
  "mcp__claude_ai_*__delete_*",
  "mcp__claude_ai_*__merge_*",
  "mcp__claude_ai_*__update_diff",
  "mcp__claude_ai_*__submit_diff_review",
  "mcp__claude_ai_*__resolve_diff_thread",
  "mcp__claude_ai_*__save_diff_comment",
  "mcp__claude_ai_*__share_*",
  "mcp__claude_ai_*__unshare_*",
  "mcp__claude_ai_*__mark_notification",
] as const;

/**
 * Os servidores dos .mcp.json que o Claude Code carregaria num turno nesta pasta: o da pasta e os das
 * de cima, o mais perto primeiro, sem repetir. Pelo caminho real, que é o que o Claude Code vê quando
 * o motor o abre na pasta (/tmp é /private/tmp). Um .mcp.json que não se lê ou não é JSON conta como
 * vazio.
 */
export function folderMcpServers(cwd: string): string[] {
  const names = new Set<string>();
  for (let dir = realPath(cwd); ; dir = dirname(dir)) {
    for (const name of mcpJsonServers(join(dir, ".mcp.json"))) names.add(name);
    if (dirname(dir) === dir) break;
  }
  return [...names];
}

function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function mcpJsonServers(file: string): string[] {
  try {
    return Object.keys((JSON.parse(readFileSync(file, "utf8")) as { mcpServers?: object }).mcpServers ?? {});
  } catch {
    return [];
  }
}

/** O aviso do Claude Code sobre os servidores que a lista de permitidos barrou: ruído, não o erro. */
const BLOCKED_NOTICE = /^Warning: (?:claude\.ai MCP servers|MCP server) blocked by enterprise policy:/;

/** O stderr de um turno sem os avisos dos conectores barrados (que listam todos os da conta). */
export function stderrNoise(text: string): string {
  return text
    .split("\n")
    .filter((line) => !BLOCKED_NOTICE.test(line.trim()))
    .join("\n");
}

/** Quanto do plano já foi usado, como o Claude Code informa a cada turno. */
export type PlanUsage = {
  fiveHour?: { utilization: number; resetsAt: Date };
  sevenDay?: { utilization: number; resetsAt: Date };
};

/** O aviso com que o Claude Code encerra um turno quando o plano chega ao limite. */
const PLAN_LIMIT = /hit your .*limit|usage limit reached/i;
/**
 * Quando a janela volta, como o Claude Code escreve ("You've hit your 5-hour limit · resets …"):
 * "11:30pm (America/Sao_Paulo)" ou "9pm (…)" quando renova em até 24 h; "Dec 6, 5am (…)", com o ano
 * se for outro, quando renova depois disso. O fuso entre parênteses pode faltar (aí é o da máquina,
 * a mesma em que o Claude Code roda). Depois do horário pode vir " · progress saved".
 */
const RESETS = /resets\s+([^·\n]+)/i;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
/** Uma folga depois da renovação, para não chegar antes dela. */
const AFTER_RESET_MS = 60_000;
/** Sem saber quando renova: tenta de novo daqui a pouco, sem gastar nada até lá. */
const UNKNOWN_RESET_RETRY_MS = 30 * 60_000;

/** Se o erro é o aviso de que o plano chegou ao limite. */
export function isPlanLimit(error: string): boolean {
  return PLAN_LIMIT.test(error);
}

/**
 * Quando tentar de novo um turno que parou no limite do plano; undefined se o erro não é o limite.
 * O horário vem do próprio aviso ("You've hit your 5-hour limit · resets 11:30pm
 * (America/Sao_Paulo)"); sem ele, da janela do uso que se esgotou; sem os dois, daqui a 30 min.
 */
export function planLimitRetryAt(error: string, now: Date, usage?: PlanUsage | null): Date | undefined {
  if (!isPlanLimit(error)) return undefined;
  const stated = resetFromMessage(error, now);
  if (stated) return new Date(stated.getTime() + AFTER_RESET_MS);
  const exhausted = [usage?.fiveHour, usage?.sevenDay]
    .filter((window) => window !== undefined && window.utilization >= 1 && window.resetsAt > now)
    .map((window) => window!.resetsAt.getTime());
  if (exhausted.length > 0) return new Date(Math.max(...exhausted) + AFTER_RESET_MS);
  return new Date(now.getTime() + UNKNOWN_RESET_RETRY_MS);
}

/**
 * O instante da renovação que o aviso diz. Só com a hora: a próxima vez que o relógio do fuso a marca
 * (o Claude Code só omite a data quando é em até 24 h). Com a data: aquele dia e hora no fuso, no ano
 * corrente se o aviso não diz outro. undefined se não der para ler, ou se der um instante passado.
 */
function resetFromMessage(error: string, now: Date): Date | undefined {
  let text = RESETS.exec(error)?.[1]?.trim();
  if (!text) return undefined;
  let timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const zone = /\(([^)]+)\)\s*$/.exec(text);
  if (zone) {
    timeZone = zone[1]!.trim();
    text = text.slice(0, zone.index).trim();
  }
  const date = /^([a-z]{3})[a-z]*\.?\s+(\d{1,2})(?:,\s*(\d{4}))?\s*,?\s*/i.exec(text);
  if (date) text = text.slice(date[0].length);
  const time = /^(\d{1,2})(?::(\d{2}))?\s*([ap]m)$/i.exec(text.trim());
  if (!time && (!date || text.trim())) return undefined;
  let hour = 0;
  let minute = 0;
  if (time) {
    const hour12 = Number(time[1]);
    minute = Number(time[2] ?? 0);
    if (hour12 < 1 || hour12 > 12 || minute > 59) return undefined;
    hour = (hour12 % 12) + (time[3]!.toLowerCase() === "pm" ? 12 : 0);
  }
  const wall = wallClock(now, timeZone);
  if (!wall) return undefined;
  if (!date) {
    const minutes = (hour * 60 + minute - (wall.hour * 60 + wall.minute) + 24 * 60) % (24 * 60);
    const startOfMinute = now.getTime() - (now.getTime() % 60_000);
    return new Date(startOfMinute + minutes * 60_000);
  }
  const month = MONTHS.indexOf(date[1]!.toLowerCase());
  const day = Number(date[2]);
  if (month < 0 || day < 1 || day > 31) return undefined;
  const year = date[3] ? Number(date[3]) : wall.year;
  // O instante cujo relógio no fuso marca aquela data e hora: parte da conta como se fosse UTC e
  // corrige pela diferença do fuso naquele instante (duas vezes, por causa do horário de verão).
  const target = Date.UTC(year, month, day, hour, minute);
  let instant = target;
  for (let pass = 0; pass < 2; pass++) {
    const seen = wallClock(new Date(instant), timeZone);
    if (!seen) return undefined;
    instant += target - Date.UTC(seen.year, seen.month, seen.day, seen.hour, seen.minute);
  }
  return instant > now.getTime() ? new Date(instant) : undefined;
}

/** O que o relógio marca num fuso, num instante; undefined se o fuso não existe. */
function wallClock(at: Date, timeZone: string): { year: number; month: number; day: number; hour: number; minute: number } | undefined {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      hourCycle: "h23",
    }).formatToParts(at);
    const part = (type: string) => Number(parts.find((entry) => entry.type === type)?.value);
    return { year: part("year"), month: part("month") - 1, day: part("day"), hour: part("hour"), minute: part("minute") };
  } catch {
    return undefined;
  }
}

export type ClaudeEvent =
  | { type: "init"; sessionId: string; model: string }
  /** `parent`: veio de um subagente (a ferramenta Agent que o lançou), não do agente. */
  | { type: "text"; text: string; parent?: string }
  | { type: "tool"; id: string; name: string; detail: string; parent?: string; background?: boolean }
  | { type: "tool_result"; id: string; error?: string; parent?: string }
  /**
   * Uma tarefa em segundo plano (um subagente, ou um comando longo) começou, avançou ou terminou.
   * `taskType` vem no começo: `local_agent` é um subagente, inclusive um retomado com SendMessage.
   */
  | {
      type: "task";
      phase: "started" | "progress" | "done";
      toolUseId: string;
      taskId?: string;
      taskType?: string;
      description?: string;
      status?: string;
      summary?: string;
    }
  | { type: "plan_usage"; usage: PlanUsage }
  /** A sessão foi compactada (pelo autocompact) para caber na janela do modelo. */
  | { type: "compacted" }
  /** O Claude Code leu uma mensagem que chegou (o eco do --replay-user-messages). */
  | { type: "replay"; text: string }
  /** O agente leu uma mensagem mandada durante o turno (via `input`). */
  | { type: "injected"; text: string }
  /**
   * `internal`: o fim de um turno do próprio Claude Code, aberto pelo aviso de uma tarefa em segundo
   * plano (origin task-notification), e não a resposta a uma mensagem.
   */
  | { type: "result"; ok: boolean; text: string; durationMs: number; internal?: boolean; context?: ContextUsage; queued?: number };

/**
 * A entrada de um turno em andamento. A mensagem que abre o turno e as que chegam depois vão em
 * stream-json; o Claude Code lê as novas no próximo passo (depois da ferramenta em curso) e
 * considera na mesma resposta. Uma que chega depois da resposta vira o turno seguinte dele.
 */
export class TurnInput {
  #write: ((text: string) => void) | null = null;
  #end: (() => void) | null = null;
  #closed = false;
  #finished = false;
  /** Aceita mensagens novas no meio (só a conversa com a pessoa). */
  readonly injectable: boolean;
  /** Mandadas e ainda não lidas pelo agente, na ordem. */
  readonly pending: string[] = [];

  constructor(options: { injectable?: boolean } = {}) {
    this.injectable = options.injectable ?? true;
  }

  /** Liga a um processo do claude; as que esperam (de um processo que caiu) vão de novo. */
  attach(write: (text: string) => void, end: () => void): void {
    this.#write = write;
    this.#end = end;
    for (const text of this.pending) write(text);
    if (this.#finished) end();
  }

  /** Manda uma mensagem para o turno; `false` se ele já terminou (aí ela vai para a fila normal). */
  send(text: string): boolean {
    if (this.#closed || !this.injectable) return false;
    this.pending.push(text);
    this.#write?.(text);
    return true;
  }

  /** O agente está parado e nada mais vai chegar: fecha a entrada, e o Claude Code termina e sai. */
  finish(): void {
    if (this.#finished) return;
    this.#finished = true;
    this.#closed = true;
    this.#end?.();
  }

  /** Não aceita mais nada. Devolve as que não chegaram a ser lidas. */
  close(): string[] {
    this.#closed = true;
    return this.pending.splice(0);
  }
}

/** Uma mensagem de quem usa, no formato do --input-format stream-json. */
export const userLine = (text: string) => `${JSON.stringify({ type: "user", message: { role: "user", content: text } })}\n`;

/*
 * O PONTO DE COMPACTAÇÃO. O Claude Code compacta a conversa quando ela chega à janela de compactação
 * menos a reserva do resumo. Com --autocompact auto, a janela era a "do modelo, ajustada", e mudava
 * sem aviso: medido no 2.1.335 (get_context_usage), uma sessão nova dava 967 mil no Opus, no Sonnet,
 * no Fable e no Haiku 5.5, e a mesma sessão do crm-ops compactou em 967.702 tokens em 03/12/2026 e em
 * 376.882 e 371.265 em 04/12. Com a janela fixa em 400 mil, o ponto é 367 mil, em todo modelo de
 * janela maior. Compactar antes da janela inteira é o pedido da pessoa (04/12/2026: "~367K, não subir
 * para 1M"): conversa maior custa mais a cada turno, e o modelo presta menos atenção ao que fica no
 * meio dela.
 */
export const AUTOCOMPACT_WINDOW = 400_000;
/** O que o Claude Code reserva para o resumo, antes da janela (medido no 2.1.335: 400 mil dão 367 mil). */
const SUMMARY_RESERVE = 33_000;

/**
 * Quanto do contexto a sessão ocupa, depois da última chamada ao modelo, o tamanho da janela e o
 * ponto em que ela compacta.
 */
export type ContextUsage = { used: number; window: number; compactAt: number };

/** O contexto do `result`: a última chamada ao modelo (entrada, cache e saída) e a janela dele. */
export function contextUsage(message: Record<string, unknown>): ContextUsage | undefined {
  const usage = isRecord(message.usage) ? message.usage : undefined;
  const iterations = Array.isArray(usage?.iterations) ? usage.iterations.filter(isRecord) : [];
  const last = iterations.at(-1) ?? usage;
  if (!last) return undefined;
  const count = (key: string) => (typeof last[key] === "number" ? (last[key] as number) : 0);
  const used = count("input_tokens") + count("cache_read_input_tokens") + count("cache_creation_input_tokens") + count("output_tokens");
  const models = isRecord(message.modelUsage) ? Object.values(message.modelUsage).filter(isRecord) : [];
  const window = Math.max(0, ...models.map((model) => (typeof model.contextWindow === "number" ? model.contextWindow : 0)));
  return used > 0 && window > 0 ? { used, window, compactAt: Math.min(window, AUTOCOMPACT_WINDOW) - SUMMARY_RESERVE } : undefined;
}

export class ClaudeError extends Error {
  readonly exitCode: number | null;
  /** Se a sessão chegou a começar; sem isso, um `--resume` pode ter falhado por sessão inexistente. */
  readonly started: boolean;
  constructor(message: string, exitCode: number | null, started: boolean) {
    super(message);
    this.name = "ClaudeError";
    this.exitCode = exitCode;
    this.started = started;
  }
}

/*
 * O HOOK DA COMPACTAÇÃO. Antes de resumir a conversa, o Claude Code roda os hooks PreCompact e
 * acrescenta a saída de cada um ao pedido de resumo ("Additional Instructions"), sem os espaços das
 * pontas e truncada em 10 mil caracteres (as instruções têm uns mil). Sem matcher, o hook
 * vale para a compactação automática e para o /compact. Ele se soma aos hooks PreCompact da pasta, que
 * continuam rodando, e as saídas de todos vão juntas. O texto vai no próprio comando, sem arquivo: o
 * printf é do shell e não falha. Conferido em 04/12/2026, no Claude Code 2.1.335, num `claude -p` com
 * /compact.
 */
export function compactHook(instructions: string) {
  return { PreCompact: [{ hooks: [{ type: "command", command: `printf '%s\\n' ${shellQuote(instructions)}` }] }] };
}

export function claudeArgs(turn: ClaudeTurn): string[] {
  const args = [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    // A entrada também em stream-json: dá para mandar mensagens com o turno andando, e o eco diz
    // quando o agente leu cada uma.
    "--input-format",
    "stream-json",
    "--replay-user-messages",
    "--model",
    turn.model,
    // Compacta sozinho perto de 367 mil tokens (AUTOCOMPACT_WINDOW).
    "--autocompact",
    String(AUTOCOMPACT_WINDOW),
    ...(turn.effort ? ["--effort", turn.effort] : []),
    "--append-system-prompt",
    turn.systemPrompt,
    // Por padrão o Claude Code grava o prompt de sistema na primeira mensagem e o reusa em toda
    // continuação, mesmo que depois venha outro texto. O neoterm monta o prompt a cada turno (o
    // AGENT.md editado, a memória nova, se é rotina ou conversa), então ele precisa ser lido de novo
    // a cada vez.
    "--system-prompt-snapshot",
    "off",
    "--dangerously-skip-permissions",
    // Sem os hooks, plugins e servidores MCP da sua configuração pessoal. A configuração da pasta
    // (o CLAUDE.md e o .claude/ do projeto) vale, como valeria para você ali. As skills do time
    // entram por --plugin-dir, que vale mesmo assim. Dos conectores da conta, só os do turno
    // (AGENT_CONNECTORS, nos agentes).
    "--setting-sources",
    "project",
  ];
  // As --settings do turno somam-se às da pasta: o hook da compactação e a lista de permitidos.
  const settings: Record<string, unknown> = turn.compactInstructions ? { hooks: compactHook(turn.compactInstructions) } : {};
  const connectors = turn.connectors ?? [];
  if (connectors.length === 0) {
    args.push("--strict-mcp-config");
  } else {
    // Os conectores da conta só entram sem o --strict-mcp-config: aí a lista de permitidos é quem
    // barra o resto (AGENT_CONNECTORS). Os .mcp.json das pastas entrariam pelo endereço (um com o
    // Linear casa): saem pelo nome.
    settings.allowedMcpServers = [...(turn.mcp ? [turn.mcp.url] : []), ...connectors].map((serverUrl) => ({ serverUrl }));
    const folder = folderMcpServers(turn.cwd);
    if (folder.length > 0) settings.disabledMcpjsonServers = folder;
    args.push("--disallowedTools", DENIED_CONNECTOR_TOOLS.join(","));
  }
  if (Object.keys(settings).length > 0) args.push("--settings", JSON.stringify(settings));
  if (turn.mcp) {
    args.push(
      "--mcp-config",
      JSON.stringify({
        mcpServers: {
          [MCP_SERVER_NAME]: {
            type: "http",
            url: turn.mcp.url,
            headers: { Authorization: `Bearer ${turn.mcp.token}` },
          },
        },
      }),
    );
  }
  for (const dir of turn.addDirs) args.push("--add-dir", dir);
  for (const dir of turn.pluginDirs ?? []) args.push("--plugin-dir", dir);
  args.push(turn.resume ? "--resume" : "--session-id", turn.sessionId);
  return args;
}

export async function* runClaude(turn: ClaudeTurn): AsyncGenerator<ClaudeEvent> {
  const child = spawn(CLAUDE_BIN, claudeArgs(turn), {
    cwd: turn.cwd,
    env: turnEnv(turn),
    stdio: ["pipe", "pipe", "pipe"],
    ...(turn.signal ? { signal: turn.signal } : {}),
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  exited.catch(() => {});
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-4000);
  });
  child.stdin.on("error", () => {});
  child.stdin.write(userLine(turn.prompt));
  // Fechada a entrada, ele termina o que falta e sai. Se não sair (um comando em segundo plano que
  // não acaba, como um servidor), sai à força depois de um tempo.
  let grace: ReturnType<typeof setTimeout> | undefined;
  const end = () => {
    child.stdin.end();
    grace ??= setTimeout(() => child.kill(), EXIT_GRACE_MS);
  };
  // Sem `input`, ninguém manda mais nada: a entrada fecha já (ele ainda espera os subagentes).
  const input = turn.input;
  if (input) input.attach((text) => child.stdin.write(userLine(text)), end);
  else end();
  // Sem nada no fluxo por muito tempo (um subagente travado), desiste.
  let idle: ReturnType<typeof setTimeout> | undefined;
  const awake = () => {
    if (idle) clearTimeout(idle);
    idle = setTimeout(() => child.kill(), IDLE_LIMIT_MS);
  };
  awake();

  let started = false;
  let finished = false;
  let openingEcho = true;
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      awake();
      if (!line.trim()) continue;
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      for (const event of toEvents(message, turn.cwd)) {
        if (event.type === "init") started = true;
        if (event.type === "replay") {
          // O eco da mensagem que abriu o turno; depois, o das mandadas no meio. Outros ecos (um
          // aviso que o próprio Claude Code pôs na fila) não são de ninguém.
          if (openingEcho && event.text === turn.prompt) {
            openingEcho = false;
            continue;
          }
          const at = input ? input.pending.indexOf(event.text) : -1;
          if (at >= 0) yield { type: "injected", text: input!.pending.splice(at, 1)[0]! };
          continue;
        }
        // Não para na primeira resposta: com subagentes em segundo plano, ele segue trabalhando e
        // responde de novo quando eles terminam. Quem decide que acabou é quem lê (input.finish).
        if (event.type === "result") finished = true;
        yield event;
      }
    }
    let code: number | null;
    try {
      code = await exited;
    } catch (error) {
      throw new ClaudeError(spawnFailure(error), null, started);
    }
    if (!finished) {
      throw new ClaudeError(
        stderrNoise(stderr).trim() || `o claude terminou sem resposta (código ${code})`,
        code,
        started,
      );
    }
  } finally {
    if (grace) clearTimeout(grace);
    if (idle) clearTimeout(idle);
    if (child.exitCode === null && !child.killed) child.kill();
  }
}

/** Depois de fechar a entrada, quanto ele tem para sair sozinho. */
const EXIT_GRACE_MS = 15_000;
/** Sem nenhuma linha no fluxo por tanto tempo, ele é encerrado. O prompt do revisor diz esse número. */
export const IDLE_LIMIT_MS = 20 * 60_000;

/** As ferramentas que lançam um subagente. */
export const SUBAGENT_TOOLS = new Set(["Agent", "Task"]);

function spawnFailure(error: unknown): string {
  if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
    return `não encontrei o "${CLAUDE_BIN}". Instale o Claude Code e faça login (claude, depois /login).`;
  }
  return error instanceof Error ? error.message : String(error);
}

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function contentOf(message: Json): Json[] {
  const inner = message.message;
  if (!isRecord(inner) || !Array.isArray(inner.content)) return [];
  return inner.content.filter(isRecord);
}

/** De qual subagente veio a mensagem (`parent_tool_use_id`), se veio de um. */
function parentOf(message: Json): { parent?: string } {
  return typeof message.parent_tool_use_id === "string" && message.parent_tool_use_id ? { parent: message.parent_tool_use_id } : {};
}

/** Uma linha do stream-json do Claude Code, traduzida no que o neoterm mostra e guarda. */
export function* toEvents(message: unknown, cwd: string): Generator<ClaudeEvent> {
  if (!isRecord(message)) return;
  switch (message.type) {
    case "system":
      if (message.subtype === "init" && typeof message.session_id === "string") {
        yield { type: "init", sessionId: message.session_id, model: String(message.model ?? "") };
      }
      if (message.subtype === "compact_boundary") yield { type: "compacted" };
      if (typeof message.tool_use_id === "string" && typeof message.subtype === "string") {
        const phase = { task_started: "started", task_progress: "progress", task_notification: "done" }[message.subtype];
        if (phase) {
          yield {
            type: "task",
            phase: phase as "started" | "progress" | "done",
            toolUseId: message.tool_use_id,
            ...(typeof message.task_id === "string" ? { taskId: message.task_id } : {}),
            ...(typeof message.task_type === "string" ? { taskType: message.task_type } : {}),
            ...(typeof message.description === "string" ? { description: message.description } : {}),
            ...(typeof message.status === "string" ? { status: message.status } : {}),
            ...(typeof message.summary === "string" ? { summary: message.summary } : {}),
          };
        }
      }
      return;
    case "assistant": {
      const parent = parentOf(message);
      for (const block of contentOf(message)) {
        if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
          yield { type: "text", text: block.text, ...parent };
        } else if (block.type === "tool_use") {
          const name = String(block.name ?? "ferramenta");
          const background = SUBAGENT_TOOLS.has(name) && isRecord(block.input) && block.input.run_in_background === true;
          yield { type: "tool", id: String(block.id ?? ""), name, detail: describeToolInput(name, block.input, cwd), ...parent, ...(background ? { background } : {}) };
        }
      }
      return;
    }
    case "user":
      if (message.isReplay === true) {
        const inner = isRecord(message.message) ? message.message.content : undefined;
        const text =
          typeof inner === "string"
            ? inner
            : contentOf(message)
                .map((block) => (block.type === "text" && typeof block.text === "string" ? block.text : ""))
                .join("");
        yield { type: "replay", text };
        return;
      }
      for (const block of contentOf(message)) {
        if (block.type !== "tool_result") continue;
        const id = String(block.tool_use_id ?? "");
        yield block.is_error === true
          ? { type: "tool_result", id, error: firstLine(resultText(block.content)), ...parentOf(message) }
          : { type: "tool_result", id, ...parentOf(message) };
      }
      return;
    case "rate_limit_event": {
      const usage = planUsage(message.rate_limit_info);
      if (usage) yield { type: "plan_usage", usage };
      return;
    }
    case "result":
      yield {
        type: "result",
        ok: message.subtype === "success" && message.is_error !== true,
        text: typeof message.result === "string" ? message.result : "",
        durationMs: Number(message.duration_ms ?? 0),
        ...(isRecord(message.origin) && message.origin.kind === "task-notification" ? { internal: true } : {}),
        ...(contextUsage(message) ? { context: contextUsage(message)! } : {}),
        ...(typeof message.queued_turn_count === "number" ? { queued: message.queued_turn_count } : {}),
      };
      return;
  }
}

/** Uma linha que diga o que a ferramenta fez: o arquivo, o comando, a busca. */
export function describeToolInput(name: string, input: unknown, cwd: string): string {
  if (!isRecord(input)) return "";
  const pick = (...keys: string[]) => {
    for (const key of keys) {
      const value = input[key];
      if (typeof value === "string" && value.trim()) return value;
    }
    return undefined;
  };
  const path = pick("file_path", "notebook_path", "path");
  let detail: string;
  if (name.startsWith("mcp__")) {
    // Uma consulta a outro agente: para quem e o quê.
    if (pick("agent") && pick("question")) return truncate(firstLine(`→ ${pick("agent")}: ${pick("question")}`), 120);
    // As ferramentas do neoterm: o nome da rotina, o fato, o motivo; e o horário, se houver.
    const minutes = typeof input.minutes === "number" ? `em ${input.minutes} min` : undefined;
    detail = [pick("title", "routine", "fact", "text", "tool"), pick("cron"), minutes, pick("reason")]
      .filter(Boolean)
      .join(" · ");
    return truncate(firstLine(detail || JSON.stringify(input)), 120);
  }
  switch (name) {
    case "Bash":
      detail = pick("command") ?? "";
      break;
    case "Glob":
    case "Grep":
      detail = [pick("pattern"), path ? shortPath(path, cwd) : undefined].filter(Boolean).join("  em ");
      break;
    case "WebSearch":
      detail = pick("query") ?? "";
      break;
    case "WebFetch":
      detail = pick("url") ?? "";
      break;
    default:
      detail = path ? shortPath(path, cwd) : (pick("description", "prompt", "query") ?? JSON.stringify(input));
  }
  return truncate(firstLine(detail), 120);
}

function shortPath(path: string, cwd: string): string {
  if (!isAbsolute(path)) return path;
  const inside = relative(cwd, path);
  return inside && !inside.startsWith("..") && !isAbsolute(inside) ? inside : path;
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
      .join("\n");
  }
  return "";
}

function planUsage(info: unknown): PlanUsage | undefined {
  if (!isRecord(info) || !isRecord(info.unifiedWindows)) return undefined;
  const windowOf = (value: unknown) =>
    isRecord(value) && typeof value.utilization === "number" && typeof value.resetsAt === "number"
      ? { utilization: value.utilization, resetsAt: new Date(value.resetsAt * 1000) }
      : undefined;
  const fiveHour = windowOf(info.unifiedWindows.five_hour);
  const sevenDay = windowOf(info.unifiedWindows.seven_day);
  if (!fiveHour && !sevenDay) return undefined;
  return { ...(fiveHour ? { fiveHour } : {}), ...(sevenDay ? { sevenDay } : {}) };
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0]?.trim() ?? "";
}

function truncate(text: string, max: number): string {
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : text;
}
