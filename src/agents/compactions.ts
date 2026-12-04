import { createReadStream } from "node:fs";
import { access, readdir } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { and, asc, eq, isNotNull, isNull } from "drizzle-orm";
import type { Database } from "../db/client.ts";
import { agents, conversations, groupMembers, groups, messages } from "../db/schema.ts";
import { fold } from "./history.ts";
import { type PersonMessage, selectPersonThread } from "./person-thread.ts";

/*
 * A MEDIÇÃO DA COMPACTAÇÃO. A cada compactação, o Claude Code troca a conversa por um resumo. Para
 * saber quanto do que a pessoa escreveu sobrevive, o neoterm lê o resumo de cada compactação na sessão
 * do Claude Code (~/.claude/projects) e confere as mensagens da pessoa até ali, que estão no banco:
 * quantas o resumo cita, e quantas o agente tem contando também o bloco <person_messages>
 * (src/agents/person-thread.ts), montado como seria para aquela compactação.
 */

/** Uma mensagem conta como citada quando o começo dela, deste tamanho, aparece no resumo. */
const QUOTE = 40;
/** Mensagem mais curta que isto ("ok", "sim") fica fora da conta: casaria com qualquer resumo. */
const SHORT = 20;

export type Compaction = { at: Date; trigger: string; preTokens?: number; summary: string };

/** Uma compactação e as mensagens da pessoa até ela: as contadas, as citadas no resumo e as que o agente tem com o bloco. */
export type CompactionCount = Omit<Compaction, "summary"> & { summaryChars: number; counted: number; inSummary: number; withBlock: number };

export type CompactionReport = {
  agent: string;
  /** O grupo, quando a sessão é a do agente num grupo. */
  group?: string;
  session: string;
  /** Sem o arquivo da sessão em ~/.claude/projects. */
  missing?: true;
  compactions: CompactionCount[];
};

/** Sem acento nem maiúscula, com os espaços juntados. */
const flat = (text: string) => fold(text).replace(/\s+/g, " ").trim();

/** Conta as mensagens da pessoa (em ordem) até uma compactação. */
export function countCompaction(said: PersonMessage[], { summary, ...compaction }: Compaction): CompactionCount {
  const before = said.filter((message) => message.at < compaction.at);
  const quotes = flat(summary);
  // O bloco leva as mais novas que cabem: ficam de fora as `omitted` primeiras.
  const { omitted } = selectPersonThread(before);
  let counted = 0;
  let inSummary = 0;
  let withBlock = 0;
  before.forEach((message, index) => {
    const text = flat(message.text);
    if (text.length < SHORT) return;
    const quoted = quotes.includes(text.slice(0, QUOTE));
    counted++;
    if (quoted) inSummary++;
    if (quoted || index >= omitted) withBlock++;
  });
  return { ...compaction, summaryChars: summary.length, counted, inSummary, withBlock };
}

/** As compactações de uma sessão do Claude Code, em ordem: a hora, o motivo, os tokens e o resumo. */
export async function readCompactions(file: string): Promise<Compaction[]> {
  const found: Compaction[] = [];
  let boundary: Omit<Compaction, "summary"> | undefined;
  for await (const line of createInterface({ input: createReadStream(file, "utf8"), crlfDelay: Infinity })) {
    // A sessão pode ter centenas de MB: só as linhas da compactação são lidas de verdade.
    if (!line.includes('"compact_boundary"') && !line.includes('"isCompactSummary"')) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (entry.type === "system" && entry.subtype === "compact_boundary") {
      const meta = (entry.compactMetadata ?? {}) as Record<string, unknown>;
      boundary = {
        at: new Date(String(entry.timestamp)),
        trigger: typeof meta.trigger === "string" ? meta.trigger : "",
        ...(typeof meta.preTokens === "number" ? { preTokens: meta.preTokens } : {}),
      };
    } else if (entry.isCompactSummary === true && boundary) {
      found.push({ ...boundary, summary: textOf(entry.message) });
      boundary = undefined;
    }
  }
  return found;
}

function textOf(message: unknown): string {
  const content = (message as { content?: unknown } | undefined)?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => (typeof block?.text === "string" ? block.text : "")).join("\n");
}

/** O arquivo de uma sessão: o Claude Code a guarda na pasta do projeto, e o id basta para achar. */
export async function sessionFile(projects: string, session: string): Promise<string | undefined> {
  for (const folder of await readdir(projects).catch(() => [] as string[])) {
    const file = join(projects, folder, `${session}.jsonl`);
    if (await access(file).then(() => true, () => false)) return file;
  }
  return undefined;
}

/**
 * As compactações de cada agente (ou de um), na sessão atual de cada conversa dele: a direta e a de
 * cada grupo. `projects` é a pasta das sessões do Claude Code.
 */
export async function compactionReports(db: Database, projects: string, agentId?: string): Promise<CompactionReport[]> {
  const direct = await db
    .select({ agent: agents.slug, conversationId: conversations.id, session: conversations.claudeSessionId })
    .from(conversations)
    .innerJoin(agents, eq(agents.id, conversations.agentId))
    .where(and(isNull(conversations.archivedAt), isNotNull(conversations.claudeSessionId), agentId ? eq(conversations.agentId, agentId) : undefined))
    .orderBy(asc(agents.slug));
  const inGroups = await db
    .select({ agent: agents.slug, group: groups.slug, conversationId: conversations.id, session: groupMembers.claudeSessionId })
    .from(groupMembers)
    .innerJoin(agents, eq(agents.id, groupMembers.agentId))
    .innerJoin(groups, eq(groups.id, groupMembers.groupId))
    .innerJoin(conversations, and(eq(conversations.groupId, groups.id), isNull(conversations.archivedAt)))
    .where(and(isNull(groups.deletedAt), isNotNull(groupMembers.claudeSessionId), agentId ? eq(groupMembers.agentId, agentId) : undefined))
    .orderBy(asc(agents.slug), asc(groups.slug));

  const reports: CompactionReport[] = [];
  const slots: { agent: string; group?: string; conversationId: string; session: string | null }[] = [...direct, ...inGroups];
  for (const slot of slots) {
    const session = slot.session!;
    const where = { agent: slot.agent, ...(slot.group ? { group: slot.group } : {}), session };
    const file = await sessionFile(projects, session);
    if (!file) {
      reports.push({ ...where, missing: true, compactions: [] });
      continue;
    }
    const said = await db
      .select({ at: messages.createdAt, text: messages.text })
      .from(messages)
      .where(and(eq(messages.conversationId, slot.conversationId), eq(messages.author, "person")))
      .orderBy(asc(messages.createdAt));
    reports.push({ ...where, compactions: (await readCompactions(file)).map((compaction) => countCompaction(said, compaction)) });
  }
  return reports;
}
