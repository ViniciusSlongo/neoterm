import { sql } from "drizzle-orm";
import { index, integer, primaryKey, sqliteTable, text, unique, uniqueIndex } from "drizzle-orm/sqlite-core";
import type { ExpectationItem } from "../review/expectation-text.ts";
import type { Verdict } from "../review/verdict.ts";

/*
 * O banco (SQLite, um arquivo em ~/.neoterm/neoterm.db) guarda o que o sistema registra:
 * conversas, execuções, rotinas, grupos e o estado de cada agente. Quem o agente é (nome, função,
 * escopo) fica no AGENT.md dele, que a pessoa edita; aqui ele é só um id ligado à pasta pelo `slug`.
 */

/**
 * Um subagente (a ferramenta Agent do Claude Code): o que ele está fazendo, em paralelo com o
 * agente. As ações dele não entram na resposta; contam aqui.
 */
export type SubagentTask = {
  status: "running" | "completed" | "failed" | "stopped";
  /** Quantas ferramentas ele já usou. */
  actions: number;
  /** A última coisa que fez. */
  last?: string;
  /** O que ele relatou ao terminar. */
  summary?: string;
  /** Lançado em segundo plano: segue depois que o agente responde. */
  background?: boolean;
};

/** Um pedaço do que o agente fez num turno, na ordem: palavras, ou uma ferramenta que usou. */
export type MessagePart =
  | { type: "text"; text: string }
  | { type: "tool"; name: string; detail: string; error?: string; id?: string; task?: SubagentTask };

/**
 * Quem escreveu: a pessoa, um agente, uma rotina (a instrução que disparou) ou o próprio neoterm
 * (avisos como "a rotina falhou" ou "o grupo parou").
 */
export type MessageAuthor = "person" | "agent" | "routine" | "system";

export type MessageMeta = {
  routineId?: string;
  routineTitle?: string;
  followupId?: string;
  /** Agentes chamados com @nome nesta mensagem. */
  mentions?: string[];
  /** Pediu uma decisão da pessoa com @você. */
  asksPerson?: boolean;
  /** Uma consulta de outro agente (ask_agent): quem perguntou. */
  fromAgent?: string;
  /** `plan_limit`: o plano chegou ao limite e o neoterm vai retomar o turno (é para a pessoa, não para o agente). */
  notice?: "routine_failed" | "routine_disabled" | "group_stopped" | "agent_paused" | "followup" | "access_granted" | "compacted" | "delivery" | "plan_limit";
  /** Algo entregue ao agente (src/agents/deliver.ts): de quem é e o que é. */
  delivery?: { from: string; title: string };
  /**
   * Numa resposta: quanto do contexto a sessão ocupava ao terminar, a janela do modelo e o ponto em que
   * ela compacta (as respostas mais antigas não têm o ponto).
   */
  context?: { used: number; window: number; compactAt?: number };
};

/** `agent`: respondendo a uma consulta de outro agente (ask_agent). */
export type RunTrigger = "chat" | "routine" | "followup" | "group" | "agent";
export type RunStatus = "running" | "succeeded" | "failed" | "skipped";
export type RoutineMode = "act" | "notify";
export type FollowupStatus = "scheduled" | "running" | "done" | "skipped" | "cancelled";
/**
 * `agent`: o agente agendou (schedule_followup). `plan_limit`: o neoterm agendou, para retomar a
 * sessão (o agente numa conversa) cujo turno parou no limite do plano (src/routines/resume.ts).
 */
export type FollowupKind = "agent" | "plan_limit";
/**
 * Uma consulta entre agentes (ask_agent): na fila, rodando, e como terminou. `interrupted`: o motor
 * parou no meio; `cancelled`: quem perguntou saiu de cena antes de ela rodar; `expired`: ficou na
 * fila mais que o prazo sem ir para o consultado.
 */
export type ConsultStatus = "queued" | "running" | "answered" | "failed" | "interrupted" | "cancelled" | "expired";
/**
 * O que falta para quem perguntou saber o resultado: `none` (ainda não terminou), `owed` (terminou
 * depois que a chamada voltou: a nota é devida) ou `done` (voltou na chamada, a nota foi gravada, ou
 * não há a quem entregar).
 */
export type ConsultDelivery = "none" | "owed" | "done";
/** `idle_services`: um agente parado há um tempo com serviços que ele deixou rodando. */
export type AttentionKind =
  | "access"
  | "routine_failed"
  | "routine_disabled"
  | "group_waiting"
  | "group_stopped"
  | "idle_services"
  /** Uma revisão chegou à terceira rodada seguida sem aprovação: a decisão é da pessoa. */
  | "review_decision"
  /** O git da máquina não roda o hook da trava de push: os agentes sobem sem revisão aprovada. */
  | "push_gate_off";

let lastStamp = 0;
/**
 * Um instante que nunca se repete neste processo. Mensagens são ordenadas e lidas "desde a última"
 * pelo horário, e duas gravadas no mesmo milissegundo se perderiam uma da outra.
 */
export function monotonicNow(): Date {
  lastStamp = Math.max(Date.now(), lastStamp + 1);
  return new Date(lastStamp);
}

const id = () =>
  text("id")
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID());
const at = (name: string) => integer(name, { mode: "timestamp_ms" });
const createdAt = () => at("created_at").notNull().$defaultFn(monotonicNow);
const flag = (name: string) => integer(name, { mode: "boolean" });

export const agents = sqliteTable("agents", {
  id: id(),
  /** O nome da pasta em ~/.neoterm/agents. Um agente excluído ganha um sufixo e libera o nome. */
  slug: text("slug").notNull().unique(),
  pausedAt: at("paused_at"),
  deletedAt: at("deleted_at"),
  createdAt: createdAt(),
});

export const groups = sqliteTable("groups", {
  id: id(),
  slug: text("slug").notNull().unique(),
  /** A pasta do projeto: onde os agentes do grupo trabalham. */
  folder: text("folder").notNull(),
  objective: text("objective").notNull().default(""),
  createdAt: createdAt(),
  deletedAt: at("deleted_at"),
});

export const groupMembers = sqliteTable(
  "group_members",
  {
    groupId: text("group_id")
      .notNull()
      .references(() => groups.id, { onDelete: "cascade" }),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    /** Responde quando a pessoa escreve sem chamar ninguém. */
    coordinator: flag("coordinator").notNull().default(false),
    /** A sessão do Claude Code deste agente neste grupo. */
    claudeSessionId: text("claude_session_id"),
    /** Até onde ele já leu a conversa do grupo. */
    lastSeenAt: at("last_seen_at"),
    joinedAt: createdAt(),
  },
  (table) => [primaryKey({ columns: [table.groupId, table.agentId] })],
);

export const conversations = sqliteTable(
  "conversations",
  {
    id: id(),
    /** A conversa da pessoa com um agente; nula numa conversa de grupo. */
    agentId: text("agent_id").references(() => agents.id, { onDelete: "cascade" }),
    groupId: text("group_id").references(() => groups.id, { onDelete: "cascade" }),
    /** A sessão do Claude Code que guarda o contexto desta conversa (`--resume`). */
    claudeSessionId: text("claude_session_id"),
    archivedAt: at("archived_at"),
    createdAt: createdAt(),
  },
  (table) => [index("conversations_agent_idx").on(table.agentId), index("conversations_group_idx").on(table.groupId)],
);

export const routines = sqliteTable(
  "routines",
  {
    id: id(),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    /** Onde a resposta aparece: a conversa com o agente, ou a de um grupo. */
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    instruction: text("instruction").notNull(),
    cron: text("cron").notNull(),
    timezone: text("timezone").notNull(),
    mode: text("mode").$type<RoutineMode>().notNull().default("act"),
    enabled: flag("enabled").notNull().default(true),
    nextRunAt: at("next_run_at").notNull(),
    lastRunAt: at("last_run_at"),
    enabledAt: at("enabled_at").notNull().$defaultFn(() => new Date()),
    /** Falhas seguidas desde o último sucesso ou desde que foi religada. */
    failureStreak: integer("failure_streak").notNull().default(0),
    createdAt: createdAt(),
    updatedAt: at("updated_at").notNull().$defaultFn(() => new Date()),
  },
  (table) => [
    unique("routines_agent_title_unique").on(table.agentId, table.title),
    index("routines_due_idx").on(table.enabled, table.nextRunAt),
  ],
);

export const followups = sqliteTable(
  "followups",
  {
    id: id(),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    reason: text("reason").notNull(),
    instruction: text("instruction"),
    dueAt: at("due_at").notNull(),
    status: text("status").$type<FollowupStatus>().notNull().default("scheduled"),
    kind: text("kind").$type<FollowupKind>().notNull().default("agent"),
    /** Continua um turno que só avisava: o turno do retorno também só avisa. */
    readOnly: flag("read_only").notNull().default(false),
    createdAt: createdAt(),
    finishedAt: at("finished_at"),
  },
  (table) => [index("followups_due_idx").on(table.status, table.dueAt)],
);

export const runs = sqliteTable(
  "runs",
  {
    id: id(),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    routineId: text("routine_id").references(() => routines.id, { onDelete: "set null" }),
    trigger: text("trigger").$type<RunTrigger>().notNull(),
    status: text("status").$type<RunStatus>().notNull(),
    error: text("error"),
    durationMs: integer("duration_ms"),
    startedAt: at("started_at").notNull().$defaultFn(() => new Date()),
    finishedAt: at("finished_at"),
  },
  (table) => [
    index("runs_agent_idx").on(table.agentId, table.startedAt),
    index("runs_routine_idx").on(table.routineId, table.startedAt),
  ],
);

export const messages = sqliteTable(
  "messages",
  {
    id: id(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    runId: text("run_id").references(() => runs.id, { onDelete: "set null" }),
    author: text("author").$type<MessageAuthor>().notNull(),
    agentId: text("agent_id").references(() => agents.id, { onDelete: "set null" }),
    /** O texto final; o que o agente fez no caminho está em `parts`. */
    text: text("text").notNull(),
    parts: text("parts", { mode: "json" })
      .$type<MessagePart[]>()
      .notNull()
      .$defaultFn(() => []),
    meta: text("meta", { mode: "json" })
      .$type<MessageMeta>()
      .notNull()
      .$defaultFn(() => ({})),
    createdAt: createdAt(),
  },
  (table) => [index("messages_conversation_idx").on(table.conversationId, table.createdAt)],
);

/**
 * A fila das consultas entre agentes (src/agents/consults.ts). Cada pergunta é uma linha, da chegada
 * até a entrega: um reinício do motor não perde a que estava na fila nem a resposta que faltava
 * entregar. Os nomes ficam como eram na hora da pergunta, para os textos.
 */
export const consults = sqliteTable(
  "consults",
  {
    id: id(),
    fromAgentId: text("from_agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    fromSlug: text("from_slug").notNull(),
    toAgentId: text("to_agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    toSlug: text("to_slug").notNull(),
    /** Onde a resposta é entregue: a conversa em que quem perguntou estava (a direta ou a de um grupo). */
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    /** Quem perguntou estava num turno que só avisa: o turno que o acorda também só avisa. */
    readOnly: flag("read_only").notNull().default(false),
    question: text("question").notNull(),
    /** A pergunta sem espaços nas pontas, em sha256: a mesma pergunta, da mesma conversa, não entra duas vezes. */
    questionHash: text("question_hash").notNull(),
    status: text("status").$type<ConsultStatus>().notNull().default("queued"),
    /** A chamada de quem perguntou ainda espera a resposta (só quem achou o consultado livre). */
    awaiting: flag("awaiting").notNull().default(false),
    delivery: text("delivery").$type<ConsultDelivery>().notNull().default("none"),
    answer: text("answer"),
    error: text("error"),
    /** Parou no limite do plano: volta a rodar só depois disto. */
    notBefore: at("not_before"),
    /** A pergunta já gravada na conversa do consultado: numa nova tentativa, não grava de novo. */
    questionMessageId: text("question_message_id"),
    runId: text("run_id").references(() => runs.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    startedAt: at("started_at"),
    finishedAt: at("finished_at"),
  },
  (table) => [
    index("consults_target_idx").on(table.toAgentId, table.status, table.createdAt),
    index("consults_asker_idx").on(table.fromAgentId, table.status),
    index("consults_delivery_idx").on(table.delivery),
    uniqueIndex("consults_pending_unique")
      .on(table.fromAgentId, table.toAgentId, table.conversationId, table.questionHash)
      .where(sql`status in ('queued', 'running')`),
  ],
);

/**
 * A expectativa de uma tarefa (src/review/expectations.ts), no formato da skill hw:expectativa. A
 * cabeça diz de quem é e de que projeto; cada versão é gravada uma vez e não muda mais. Mudar a
 * expectativa é gravar a versão seguinte, com o que mudou, por quê e quem pediu. O número é o que
 * agentes e pessoas usam para falar dela ("expectativa 7").
 */
export const expectations = sqliteTable(
  "expectations",
  {
    number: integer("number").primaryKey({ autoIncrement: true }),
    title: text("title").notNull(),
    /** A pasta do projeto, um caminho absoluto. */
    folder: text("folder").notNull(),
    /** Quem registrou: só ele grava versões novas. Sem chave estrangeira, para o registro durar. */
    agentId: text("agent_id").notNull(),
    /** O nome dele na hora do registro. */
    agentSlug: text("agent_slug").notNull(),
    createdAt: createdAt(),
  },
  (table) => [index("expectations_folder_idx").on(table.folder, table.createdAt)],
);

export const expectationVersions = sqliteTable(
  "expectation_versions",
  {
    number: integer("expectation_number")
      .notNull()
      .references(() => expectations.number, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    text: text("text").notNull(),
    /** Os itens E1, E2… lidos do texto quando a versão foi gravada. */
    items: text("items", { mode: "json" }).$type<ExpectationItem[]>().notNull(),
    /** Da versão 2 em diante: o que mudou, por quê e quem pediu. */
    changeWhat: text("change_what"),
    changeWhy: text("change_why"),
    changeBy: text("change_by"),
    createdAt: createdAt(),
  },
  (table) => [primaryKey({ columns: [table.number, table.version] })],
);

/**
 * A revisão de uma tarefa (src/review/reviews.ts): uma por expectativa, com a sessão do revisor no
 * Claude Code, retomada a cada rodada. A pasta é a da expectativa, e é nela que o revisor trabalha
 * (a mesma pasta em todas as rodadas: o Claude Code guarda a sessão pela pasta de trabalho).
 */
export const reviews = sqliteTable("reviews", {
  number: integer("number").primaryKey({ autoIncrement: true }),
  expectationNumber: integer("expectation_number")
    .notNull()
    .unique()
    .references(() => expectations.number),
  /** Quem pediu: o autor da expectativa, que recebe o veredito. */
  agentId: text("agent_id").notNull(),
  agentSlug: text("agent_slug").notNull(),
  folder: text("folder").notNull(),
  /** A sessão do revisor; muda só se a anterior sumir. */
  sessionId: text("session_id").notNull(),
  /** A sessão chegou a existir (o Claude Code começou): a próxima vez a retoma, em vez de criá-la. */
  sessionStarted: flag("session_started").notNull().default(false),
  createdAt: createdAt(),
});

export type ReviewRoundStatus = "queued" | "running" | "done" | "failed";

/**
 * Uma rodada: o commit pedido, a versão da expectativa daquela hora, o que o autor mandou, e como
 * terminou. `delivery` é o mesmo ciclo das consultas: o veredito devido sobrevive a um restart.
 */
export const reviewRounds = sqliteTable(
  "review_rounds",
  {
    reviewNumber: integer("review_number")
      .notNull()
      .references(() => reviews.number, { onDelete: "cascade" }),
    round: integer("round").notNull(),
    expectationVersion: integer("expectation_version").notNull(),
    commit: text("commit").notNull(),
    base: text("base").notNull(),
    request: text("request").notNull(),
    tested: text("tested").notNull(),
    /** A conversa em que o autor pediu esta rodada: é ali que o veredito entra. */
    conversationId: text("conversation_id").notNull(),
    /** Quem pediu estava num turno que só avisa: o turno que o acorda também só avisa. */
    readOnly: flag("read_only").notNull().default(false),
    status: text("status").$type<ReviewRoundStatus>().notNull().default("queued"),
    /** Quantas vezes começou: um restart no meio conta uma. */
    attempts: integer("attempts").notNull().default(0),
    /** Parou no limite do plano: volta a rodar só depois disto. */
    notBefore: at("not_before"),
    /** O pedido desta rodada já está na sessão do revisor: uma nova tentativa só manda continuar. */
    promptSent: flag("prompt_sent").notNull().default(false),
    /** A resposta final do revisor (o resumo e o bloco), guardada logo que chega: um restart não repete a revisão. */
    output: text("output"),
    /**
     * O bloco veio errado, e a correção foi pedida e respondida (uma vez só). Vai junto com a resposta
     * corrigida: pedida e sem resposta (o motor parou ou caiu), ela é pedida de novo.
     */
    correctionAsked: flag("correction_asked").notNull().default(false),
    /** Os achados do veredito já foram para o registro (review_findings). Ao ligar, o que faltar entra, na ordem. */
    findingsRecorded: flag("findings_recorded").notNull().default(false),
    verdict: text("verdict", { mode: "json" }).$type<Verdict>(),
    /** Do veredito, para as consultas das Partes 3 e 4. */
    verdictStatus: text("verdict_status").$type<"aprovado" | "mudancas">(),
    blockers: integer("blockers"),
    error: text("error"),
    delivery: text("delivery").$type<ConsultDelivery>().notNull().default("none"),
    createdAt: createdAt(),
    startedAt: at("started_at"),
    finishedAt: at("finished_at"),
  },
  (table) => [
    primaryKey({ columns: [table.reviewNumber, table.round] }),
    index("review_rounds_status_idx").on(table.status, table.createdAt),
    index("review_rounds_commit_idx").on(table.commit, table.verdictStatus),
    // Uma rodada pendente por revisão: a sessão do revisor é uma só.
    uniqueIndex("review_rounds_pending_unique")
      .on(table.reviewNumber)
      .where(sql`status in ('queued', 'running')`),
  ],
);

/** Na fila, rodando, passou (a rodada abriu), falhou (a recusa) ou não rodou (erro do neoterm). */
export type ReviewCheckStatus = "queued" | "running" | "passed" | "failed" | "error";

/**
 * A checagem do projeto antes de uma rodada (src/review/checks.ts): o comando que o projeto declara
 * em .neoterm/review-check.sh, como estava no commit base, rodado numa worktree no commit pedido.
 * Guarda o pedido da rodada: se passar, a rodada é gravada com ele. Se falhar, a rodada não abre, e a
 * recusa vai a quem pediu e ao registro dos achados. Uma pendente por revisão, como as rodadas.
 */
export const reviewChecks = sqliteTable(
  "review_checks",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    reviewNumber: integer("review_number")
      .notNull()
      .references(() => reviews.number, { onDelete: "cascade" }),
    /** A rodada que ela guarda: a que abre se passar. */
    round: integer("round").notNull(),
    expectationVersion: integer("expectation_version").notNull(),
    commit: text("commit").notNull(),
    base: text("base").notNull(),
    request: text("request").notNull(),
    tested: text("tested").notNull(),
    conversationId: text("conversation_id").notNull(),
    readOnly: flag("read_only").notNull().default(false),
    /** O comando: o arquivo de checagem como estava no commit base. */
    command: text("command").notNull(),
    status: text("status").$type<ReviewCheckStatus>().notNull().default("queued"),
    /** Quantas vezes começou: um restart no meio conta uma. */
    attempts: integer("attempts").notNull().default(0),
    /** A worktree e o grupo de processos da tentativa em andamento: o próximo início encerra o que sobrar. */
    worktree: text("worktree"),
    pgid: integer("pgid"),
    exitCode: integer("exit_code"),
    /** Passou do teto e foi encerrada. */
    timedOut: flag("timed_out").notNull().default(false),
    /** O fim da saída (a saída inteira fica no log). */
    output: text("output"),
    /** Por que não rodou (status error). */
    error: text("error"),
    delivery: text("delivery").$type<ConsultDelivery>().notNull().default("none"),
    createdAt: createdAt(),
    startedAt: at("started_at"),
    finishedAt: at("finished_at"),
  },
  (table) => [
    index("review_checks_status_idx").on(table.status, table.createdAt),
    index("review_checks_review_idx").on(table.reviewNumber),
    uniqueIndex("review_checks_pending_unique")
      .on(table.reviewNumber)
      .where(sql`status in ('queued', 'running')`),
  ],
);

/** O que precisa da pessoa: um acesso pedido, uma rotina com problema, um grupo esperando. */
/** Aberto: está no último veredito. Resolvido: o revisor o pôs em "anteriores" como resolvido. Não repetido: sumiu do veredito seguinte sem ser dado como resolvido. */
export type FindingStatus = "open" | "resolved" | "dropped";

/**
 * Os achados das revisões, um registro por achado de cada revisão (Parte 4). A chave é o id que o
 * revisor deu (A1, A2...): o mesmo achado mantém o id em todas as rodadas da revisão (skill
 * hw:revisao). Os campos vêm do veredito mais recente em que ele apareceu. As horas são as das
 * rodadas, não as de quando o registro foi escrito: registrar de novo dá o mesmo resultado.
 */
export const reviewFindings = sqliteTable(
  "review_findings",
  {
    reviewNumber: integer("review_number")
      .notNull()
      .references(() => reviews.number, { onDelete: "cascade" }),
    findingId: text("finding_id").notNull(),
    level: text("level").$type<"bloqueia" | "sugestao">().notNull(),
    angle: text("angle"),
    rule: text("rule"),
    location: text("location"),
    text: text("text").notNull(),
    evidence: text("evidence"),
    suggestion: text("suggestion"),
    status: text("status").$type<FindingStatus>().notNull().default("open"),
    /** A rodada em que apareceu, e a última em que estava no veredito. */
    firstRound: integer("first_round").notNull(),
    lastRound: integer("last_round").notNull(),
    /** A rodada que o deu como resolvido, ou em que ele sumiu. */
    closedRound: integer("closed_round"),
    /** Quando a rodada em que ele apareceu terminou: é por aqui que se consulta o período. */
    foundAt: at("found_at").notNull(),
    closedAt: at("closed_at"),
    /**
     * A recusa de uma checagem (src/review/checks.ts), e não um achado do revisor: first_round é a
     * rodada que ela guardava, e só uma checagem que passa o fecha.
     */
    checkId: integer("check_id").references(() => reviewChecks.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({ columns: [table.reviewNumber, table.findingId] }),
    index("review_findings_found_idx").on(table.foundAt),
  ],
);

export const attention = sqliteTable(
  "attention",
  {
    id: id(),
    kind: text("kind").$type<AttentionKind>().notNull(),
    agentId: text("agent_id").references(() => agents.id, { onDelete: "cascade" }),
    groupId: text("group_id").references(() => groups.id, { onDelete: "cascade" }),
    routineId: text("routine_id").references(() => routines.id, { onDelete: "cascade" }),
    /** A revisão presa (review_decision): cada revisão tem o seu item. */
    reviewNumber: integer("review_number").references(() => reviews.number, { onDelete: "cascade" }),
    text: text("text").notNull(),
    /** Num pedido de acesso, a ferramenta pedida. */
    tool: text("tool"),
    createdAt: createdAt(),
    resolvedAt: at("resolved_at"),
  },
  (table) => [index("attention_open_idx").on(table.resolvedAt)],
);
