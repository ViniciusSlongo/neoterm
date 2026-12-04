import { type AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { chatWithAgent, injectIntoChat } from "../agents/chat.ts";
import { compactionReports } from "../agents/compactions.ts";
import {
  AgentNotFound,
  AgentProblem,
  createAgent,
  EFFORTS,
  loadAgent,
  readAgentFields,
  updateAgent,
} from "../agents/identity.ts";
import { planReset, removeAgent, reset, setPaused } from "../agents/lifecycle.ts";
import { NOTES_MAX_LENGTH, readNotes, writeNotes } from "../agents/notes.ts";
import { Neoterm } from "../app.ts";
import { resolveAttention } from "../attention.ts";
import { AccountRefused, sharedSessions } from "../accounts.ts";
import { DAEMON_PORT, readSettings, writeSettings } from "../config.ts";
import { listIntegrations } from "../integrations.ts";
import { agentProcesses, stopProcesses } from "../processes.ts";
import { applyMigrations, connect, errorMessage } from "../db/client.ts";
import type { NeotermEvent, TurnEvent } from "../events.ts";
import { GroupProblem, addMember, createGroup, deleteGroup, getGroup, removeMember, updateGroup } from "../groups/store.ts";
import { FollowupRefused, cancelFollowup, pendingFollowups } from "../routines/followups.ts";
import { ExpectationRefused, getExpectation, listExpectations } from "../review/expectations.ts";
import { listReviews, reviewDetail } from "../review/log.ts";
import { approvalOf } from "../review/reviews.ts";
import { FULL_SHA } from "../runner/push-gate.ts";
import {
  createRoutine,
  deleteRoutine,
  getRoutine,
  listRoutines,
  RoutineRefused,
  updateRoutine,
} from "../routines/store.ts";
import { agentRowById, ensureAgentRow, findAgentRow, lastMessages, mainConversation } from "../store/conversations.ts";
import { desc, eq } from "drizzle-orm";
import { runs } from "../db/schema.ts";

/*
 * O motor: um servidor HTTP só em 127.0.0.1, que o CLI e a interface de terminal usam. Ele é o
 * único que abre o banco e o único que roda agentes.
 *
 * UM TURNO NÃO DEPENDE DE QUEM PEDIU. Se o terminal que mandou a mensagem fechar no meio, o agente
 * termina o que estava fazendo e a resposta fica na conversa.
 */

const Text = z.object({ text: z.string().trim().min(1).max(100_000) });
/** `inject`: se ele estiver respondendo, a mensagem entra na resposta em andamento (a interface manda). */
const ChatMessage = Text.extend({ inject: z.boolean().optional() });
const Confirm = z.object({ confirm: z.literal(true) });
const Notes = z.object({ text: z.string().max(NOTES_MAX_LENGTH) });
const SettingsPatch = z.object({
  accent: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, "use uma cor no formato #RRGGBB")
    .nullable()
    .optional(),
  defaultModel: z.string().min(1).optional(),
  /** O esforço padrão dos agentes; null volta ao do Claude Code. */
  defaultEffort: z.enum(EFFORTS, { error: `use um destes: ${EFFORTS.join(", ")}` }).nullable().optional(),
  notesPinned: z.boolean().optional(),
});
const UseAccount = z.object({ name: z.string().min(1) });
const LoginCode = z.object({ code: z.string() });
const StopProcesses = z.object({ pids: z.array(z.number().int().positive()).optional(), all: z.boolean().optional() });
const GroupPatch = z.object({
  folder: z.string().min(1).optional(),
  objective: z.string().max(10_000).optional(),
  members: z.array(z.string().min(1)).min(1).optional(),
});
const AgentPatch = z.object({
  title: z.string().max(200).optional(),
  role: z.string().max(100_000).optional(),
  model: z.string().min(1).nullable().optional(),
  effort: z.enum(EFFORTS).nullable().optional(),
  folders: z.array(z.string().min(1)).min(1).optional(),
});
const NewAgent = z.object({
  slug: z.string().min(1),
  name: z.string().optional(),
  title: z.string().optional(),
  role: z.string().optional(),
  model: z.string().optional(),
  effort: z.enum(EFFORTS).optional(),
  folders: z.array(z.string(), { error: "escolha pelo menos uma pasta: o escopo onde o agente vai trabalhar" }),
});
const NewRoutine = z.object({
  agent: z.string().min(1),
  group: z.string().optional(),
  title: z.string().min(1),
  instruction: z.string().min(1),
  cron: z.string().min(1),
  timezone: z.string().optional(),
  mode: z.enum(["act", "notify"]).optional(),
});
const RoutinePatch = z.object({
  title: z.string().min(1).optional(),
  instruction: z.string().min(1).optional(),
  cron: z.string().min(1).optional(),
  timezone: z.string().optional(),
  mode: z.enum(["act", "notify"]).optional(),
  enabled: z.boolean().optional(),
});
const NewGroup = z.object({
  slug: z.string().min(1),
  folder: z.string().min(1),
  objective: z.string().optional(),
  members: z.array(z.string().min(1)).min(1),
  coordinator: z.string().optional(),
});

class BadRequest extends Error {}

async function body<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new BadRequest(`${issue?.path.join(".") || "corpo"}: ${issue?.message ?? "inválido"}`);
  }
  return parsed.data;
}

export function createApp(neoterm: Neoterm): Hono {
  const { db, bus } = neoterm.core;
  const app = new Hono();

  app.onError((error, c) => {
    if (error instanceof AgentNotFound) return c.json({ error: error.message }, 404);
    if (error instanceof BadRequest) return c.json({ error: error.message }, 400);
    if (
      error instanceof AgentProblem ||
      error instanceof GroupProblem ||
      error instanceof RoutineRefused ||
      error instanceof FollowupRefused ||
      error instanceof ExpectationRefused ||
      error instanceof AccountRefused
    ) {
      return c.json({ error: error.message }, 422);
    }
    console.error(error);
    return c.json({ error: errorMessage(error) }, 500);
  });

  app.get("/health", (c) => c.json({ ok: true }));
  app.get("/state", async (c) => c.json(await neoterm.state()));
  app.get("/dashboard", async (c) => c.json(await neoterm.dashboard()));
  // As compactações de cada agente (ou de um) e quanto do que a pessoa escreveu sobrou nelas.
  app.get("/compactions", async (c) => {
    const slug = c.req.query("agent");
    const row = slug ? await findAgentRow(db, (await loadAgent(slug)).slug) : undefined;
    const reports = slug && !row ? [] : await compactionReports(db, sharedSessions(), row?.id);
    return c.json({ timezone: (await readSettings()).timezone, reports });
  });
  // As preferências: a cor da interface e o modelo padrão dos agentes.
  app.get("/settings", async (c) => c.json(await readSettings()));
  // As contas do Claude (src/accounts.ts): a lista, e a troca. Entrar numa conta nova é no terminal
  // (neoterm account add), pelo login do próprio Claude Code.
  app.get("/accounts", async (c) => c.json({ accounts: await neoterm.accounts() }));
  app.post("/accounts/use", async (c) => {
    const { name } = await body(c.req.raw, UseAccount);
    return c.json({ account: await neoterm.useAccount(name) });
  });
  // Entrar com uma conta pela tela (src/account-login.ts): o login do Claude Code abre no navegador.
  app.get("/accounts/login", (c) => c.json({ login: neoterm.logins.view() }));
  app.post("/accounts/login", async (c) => {
    const { name } = await body(c.req.raw, UseAccount);
    return c.json({ login: await neoterm.logins.start(name) });
  });
  app.post("/accounts/login/code", async (c) => {
    const { code } = await body(c.req.raw, LoginCode);
    return c.json({ login: neoterm.logins.code(code) });
  });
  app.delete("/accounts/login", async (c) => c.json({ login: await neoterm.logins.cancel() }));
  app.patch("/settings", async (c) => {
    const patch = await body(c.req.raw, SettingsPatch);
    const current = await readSettings();
    const next = { ...current, ...patch };
    if (patch.accent === null) delete next.accent;
    if (patch.defaultEffort === null) delete next.defaultEffort;
    await writeSettings(next as Awaited<ReturnType<typeof readSettings>>);
    bus.changed("settings");
    return c.json(await readSettings());
  });
  // As integrações (MCP) como o Claude Code as vê; ?refresh=1 testa de novo.
  app.get("/integrations", async (c) => c.json(await listIntegrations({ refresh: c.req.query("refresh") === "1" })));

  app.get("/events", (c) =>
    streamSSE(c, async (stream) => {
      const queue: NeotermEvent[] = [];
      let wake: (() => void) | undefined;
      const unsubscribe = bus.subscribe((event) => {
        queue.push(event);
        wake?.();
      });
      stream.onAbort(() => {
        unsubscribe();
        wake?.();
      });
      await stream.writeSSE({ event: "ready", data: "{}" });
      while (!stream.aborted) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => {
            wake = resolve;
            setTimeout(resolve, 15_000);
          });
          wake = undefined;
          if (queue.length === 0 && !stream.aborted) await stream.writeSSE({ event: "ping", data: "{}" });
          continue;
        }
        const event = queue.shift() as NeotermEvent;
        await stream.writeSSE({ event: event.type, data: JSON.stringify(event) });
      }
      unsubscribe();
    }),
  );

  // As ferramentas do neoterm para os agentes (MCP por HTTP, sem estado).
  app.post("/mcp", async (c) => {
    const payload = await c.req.json().catch(() => null);
    const { status, body: response } = await neoterm.hub.handle(c.req.header("authorization"), payload);
    if (response === undefined) return c.body(null, status as 202);
    return c.json(response, status as 200);
  });
  app.get("/mcp", (c) => c.body(null, 405));
  app.delete("/mcp", (c) => c.body(null, 405));

  // Agentes
  app.get("/agents", async (c) => {
    const state = await neoterm.state();
    return c.json({ agents: state.agents, problems: state.problems });
  });
  app.post("/agents", async (c) => {
    const input = await body(c.req.raw, NewAgent);
    const agent = await createAgent(input);
    await ensureAgentRow(db, agent.slug);
    bus.changed("agents");
    return c.json({ agent: await loadAgent(agent.slug) }, 201);
  });
  app.get("/agents/:slug", async (c) => {
    const agent = await loadAgent(c.req.param("slug"));
    const row = await ensureAgentRow(db, agent.slug);
    return c.json({ agent, paused: Boolean(row.pausedAt) });
  });
  app.get("/agents/:slug/messages", async (c) => {
    const agent = await loadAgent(c.req.param("slug"));
    const row = await findAgentRow(db, agent.slug);
    const limit = clampLimit(c.req.query("limit"));
    if (!row) return c.json({ messages: [] });
    const conversation = await mainConversation(db, row.id);
    return c.json({ messages: await lastMessages(db, conversation.id, limit) });
  });
  app.post("/agents/:slug/messages", async (c) => {
    const agent = await loadAgent(c.req.param("slug"));
    const { text, inject } = await body(c.req.raw, ChatMessage);
    // Com uma resposta em andamento, a mensagem entra nela (ele lê no próximo passo).
    if (inject && (await injectIntoChat(neoterm.core, agent.slug, text))) return c.json({ injected: true }, 202);
    return streamSSE(c, async (stream) => {
      let writes = Promise.resolve();
      const send = (event: TurnEvent) => {
        writes = writes.then(() => stream.writeSSE({ event: event.type, data: JSON.stringify(event) })).catch(() => {});
      };
      try {
        await chatWithAgent(neoterm.core, agent.slug, text, send);
      } catch (error) {
        send({ type: "error", message: errorMessage(error) });
      }
      await writes;
    });
  });
  // O que está no AGENT.md, para editar (lê mesmo com uma pasta faltando) e a edição.
  app.get("/agents/:slug/definition", async (c) => c.json(await readAgentFields(c.req.param("slug"))));
  app.patch("/agents/:slug", async (c) => {
    const patch = await body(c.req.raw, AgentPatch);
    const agent = await updateAgent(c.req.param("slug"), patch);
    bus.changed("agents");
    return c.json({ agent });
  });
  // Os processos do agente (o turno e o que ele deixou rodando), e encerrar.
  app.get("/agents/:slug/processes", async (c) => {
    const slug = (await loadAgent(c.req.param("slug")).catch(() => ({ slug: c.req.param("slug") }))).slug;
    const list = await agentProcesses(slug);
    return c.json({ processes: list, totalBytes: list.reduce((sum, entry) => sum + entry.rssBytes, 0) });
  });
  app.post("/agents/:slug/processes/stop", async (c) => {
    const slug = c.req.param("slug");
    const input = await body(c.req.raw, StopProcesses);
    // "Todos" são os serviços; o `claude` de um turno em andamento não entra (encerrar quebraria o turno).
    const pids = input.all ? (await agentProcesses(slug)).filter((entry) => entry.kind === "service").map((entry) => entry.pid) : (input.pids ?? []);
    const stopped = await stopProcesses(slug, pids);
    void neoterm.idle.check().catch(() => {});
    return c.json({ stopped });
  });
  // As notas de quem usa sobre o agente (notas.txt na pasta dele).
  app.get("/agents/:slug/notes", async (c) => c.json(await readNotes(c.req.param("slug"))));
  app.put("/agents/:slug/notes", async (c) => {
    const { text } = await body(c.req.raw, Notes);
    await writeNotes(c.req.param("slug"), text);
    // A lateral mostra quem tem notas e tarefas abertas.
    bus.changed("agents");
    return c.json({ ok: true });
  });
  app.post("/agents/:slug/pause", async (c) => {
    await setPaused(neoterm.core, c.req.param("slug"), true);
    return c.json({ ok: true });
  });
  app.post("/agents/:slug/resume", async (c) => {
    await setPaused(neoterm.core, c.req.param("slug"), false);
    // As perguntas que esperavam a volta dele andam agora, sem esperar a varredura.
    void neoterm.consults.sweep();
    return c.json({ ok: true });
  });
  app.get("/agents/:slug/reset", async (c) => c.json({ plan: await planReset(neoterm.core, c.req.param("slug")) }));
  app.post("/agents/:slug/reset", async (c) => {
    await body(c.req.raw, Confirm);
    return c.json({ done: await reset(neoterm.core, c.req.param("slug")) });
  });
  app.delete("/agents/:slug", async (c) => {
    await body(c.req.raw, Confirm);
    const slug = c.req.param("slug");
    // Excluir move a pasta dele para a lixeira: não no meio de um turno, que trabalha nela.
    if (neoterm.core.engine.running.includes(slug)) return c.json({ error: `${slug} está trabalhando agora; exclua quando ele terminar` }, 409);
    return c.json({ trash: await removeAgent(neoterm.core, slug) });
  });
  app.get("/agents/:slug/runs", async (c) => {
    const row = await findAgentRow(db, c.req.param("slug"));
    if (!row) return c.json({ runs: [] });
    const list = await db.select().from(runs).where(eq(runs.agentId, row.id)).orderBy(desc(runs.startedAt)).limit(clampLimit(c.req.query("limit")));
    return c.json({ runs: list });
  });

  // Rotinas e retornos
  app.get("/routines", async (c) => {
    const slug = c.req.query("agent");
    const row = slug ? await findAgentRow(db, slug) : undefined;
    if (slug && !row) return c.json({ routines: [] });
    return c.json({ routines: await listRoutines(db, row ? { agentId: row.id } : {}) });
  });
  app.post("/routines", async (c) => {
    const input = await body(c.req.raw, NewRoutine);
    const agent = await loadAgent(input.agent);
    const row = await ensureAgentRow(db, agent.slug);
    let conversationId: string;
    if (input.group) {
      const group = await getGroup(db, input.group);
      if (!group.members.some((member) => member.agent.id === row.id)) {
        throw new GroupProblem(`${agent.slug} não está no grupo #${group.slug}`);
      }
      conversationId = group.conversationId;
    } else {
      conversationId = (await mainConversation(db, row.id)).id;
    }
    const settings = await readSettings();
    const routine = await createRoutine(db, {
      agentId: row.id,
      conversationId,
      title: input.title,
      instruction: input.instruction,
      cron: input.cron,
      timezone: input.timezone ?? settings.timezone,
      ...(input.mode ? { mode: input.mode } : {}),
      now: neoterm.core.now(),
    });
    bus.changed("routines");
    return c.json({ routine }, 201);
  });
  app.patch("/routines/:id", async (c) => {
    const routine = await requireRoutine(c.req.param("id"));
    const updated = await updateRoutine(db, routine, await body(c.req.raw, RoutinePatch), neoterm.core.now());
    bus.changed("routines");
    return c.json({ routine: updated });
  });
  app.delete("/routines/:id", async (c) => {
    const routine = await requireRoutine(c.req.param("id"));
    await deleteRoutine(db, routine.id);
    bus.changed("routines");
    return c.json({ ok: true });
  });
  app.post("/routines/:id/run", async (c) => {
    const routine = await requireRoutine(c.req.param("id"));
    void neoterm.routines.fire(routine);
    return c.json({ ok: true }, 202);
  });
  app.get("/routines/:id/runs", async (c) => {
    const routine = await requireRoutine(c.req.param("id"));
    const list = await db.select().from(runs).where(eq(runs.routineId, routine.id)).orderBy(desc(runs.startedAt)).limit(clampLimit(c.req.query("limit")));
    return c.json({ runs: list });
  });
  app.get("/followups", async (c) => c.json({ followups: await pendingFollowups(db) }));
  // As expectativas registradas pelos agentes (só leitura): as mais recentes, de um projeto se dito.
  app.get("/expectations", async (c) => {
    const folder = c.req.query("folder");
    const limit = Number(c.req.query("limit") ?? 50) || 50;
    return c.json({ expectations: await listExpectations(db, { ...(folder ? { folder } : {}), limit }) });
  });
  app.get("/expectations/:number", async (c) => {
    const number = Number(c.req.param("number"));
    if (!Number.isInteger(number) || number < 1) throw new BadRequest("o número da expectativa é um inteiro");
    try {
      return c.json(await getExpectation(db, number));
    } catch (error) {
      if (error instanceof ExpectationRefused) return c.json({ error: error.message }, 404);
      throw error;
    }
  });
  // O log das revisões (Parte 4): a lista e o detalhe de uma, para a tela de revisões.
  app.get("/reviews", async (c) => {
    const raw = c.req.query("limit");
    const limit = raw === undefined ? undefined : Number(raw);
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) throw new BadRequest("limit é um inteiro a partir de 1");
    return c.json({ reviews: await listReviews(db, limit) });
  });
  app.get("/reviews/:number", async (c) => {
    const number = Number(c.req.param("number"));
    if (!Number.isInteger(number) || number < 1) throw new BadRequest("o número da revisão é um inteiro");
    const detail = await reviewDetail(db, number);
    return detail ? c.json(detail) : c.json({ error: `não existe revisão ${number}` }, 404);
  });
  // O commit aprovado (Parte 3): a trava de push dos agentes pergunta aqui, pelo SHA completo.
  app.get("/reviews/approved/:commit", async (c) => {
    const commit = c.req.param("commit");
    if (!FULL_SHA.test(commit)) throw new BadRequest("mande o SHA completo do commit, em minúsculas");
    const approval = await approvalOf(db, commit);
    return approval ? c.json({ approved: true, ...approval }) : c.json({ approved: false }, 404);
  });
  app.delete("/followups/:id", async (c) => {
    const ok = await cancelFollowup(db, c.req.param("id"));
    if (ok) bus.changed("routines");
    return c.json({ ok });
  });

  // Grupos
  app.get("/groups", async (c) => c.json({ groups: (await neoterm.state()).groups }));
  app.post("/groups", async (c) => {
    const input = await body(c.req.raw, NewGroup);
    const members = [];
    for (const slug of input.members) {
      const agent = await loadAgent(slug);
      members.push({ agentId: (await ensureAgentRow(db, agent.slug)).id, coordinator: slug === input.coordinator });
    }
    const group = await createGroup(db, {
      slug: input.slug,
      folder: input.folder,
      members,
      ...(input.objective ? { objective: input.objective } : {}),
    });
    bus.changed("groups");
    return c.json({ group: { slug: group.slug, folder: group.folder, members: input.members } }, 201);
  });
  app.get("/groups/:slug/messages", async (c) => {
    const group = await getGroup(db, c.req.param("slug"));
    const slugById = Object.fromEntries(group.members.map((member) => [member.agent.id, member.agent.slug]));
    const list = await lastMessages(db, group.conversationId, clampLimit(c.req.query("limit")));
    const authors = new Map<string, string>(Object.entries(slugById));
    for (const message of list) {
      if (message.agentId && !authors.has(message.agentId)) {
        authors.set(message.agentId, (await agentRowById(db, message.agentId))?.slug ?? "agente");
      }
    }
    return c.json({ messages: list.map((message) => ({ ...message, agent: message.agentId ? authors.get(message.agentId) : null })) });
  });
  app.post("/groups/:slug/messages", async (c) => {
    const { text } = await body(c.req.raw, Text);
    return c.json(await neoterm.groups.postPersonMessage(c.req.param("slug"), text), 202);
  });
  app.post("/groups/:slug/members", async (c) => {
    const group = await getGroup(db, c.req.param("slug"));
    const { agent: slug } = await body(c.req.raw, z.object({ agent: z.string().min(1) }));
    const agent = await loadAgent(slug);
    await addMember(db, group, (await ensureAgentRow(db, agent.slug)).id);
    bus.changed("groups");
    return c.json({ ok: true });
  });
  app.delete("/groups/:slug/members/:agent", async (c) => {
    const group = await getGroup(db, c.req.param("slug"));
    const row = await findAgentRow(db, c.req.param("agent"));
    if (row) await removeMember(db, group, row.id);
    bus.changed("groups");
    return c.json({ ok: true });
  });
  // O que o grupo é hoje, para editar, e a edição. Membros em ordem: o primeiro coordena.
  app.get("/groups/:slug/definition", async (c) => {
    const group = await getGroup(db, c.req.param("slug"));
    const members = group.members.toSorted((a, b) => Number(b.coordinator) - Number(a.coordinator)).map((member) => member.agent.slug);
    return c.json({ folder: group.folder, objective: group.objective, members });
  });
  app.patch("/groups/:slug", async (c) => {
    const patch = await body(c.req.raw, GroupPatch);
    const members = [];
    for (const slug of patch.members ?? []) members.push({ agentId: (await ensureAgentRow(db, (await loadAgent(slug)).slug)).id });
    await updateGroup(db, c.req.param("slug"), {
      ...(patch.folder !== undefined ? { folder: patch.folder } : {}),
      ...(patch.objective !== undefined ? { objective: patch.objective } : {}),
      ...(patch.members !== undefined ? { members } : {}),
    });
    bus.changed("groups");
    return c.json({ ok: true });
  });
  app.delete("/groups/:slug", async (c) => {
    await body(c.req.raw, Confirm);
    const group = await getGroup(db, c.req.param("slug"));
    if (neoterm.groups.isBusy(group.id)) return c.json({ error: `#${group.slug} está conversando agora; exclua quando a rodada terminar` }, 409);
    await deleteGroup(db, group, neoterm.core.now());
    bus.changed("groups");
    return c.json({ ok: true });
  });

  // Precisa de você
  app.post("/attention/:id/resolve", async (c) => c.json({ ok: await resolveAttention(db, bus, c.req.param("id")) }));

  async function requireRoutine(id: string) {
    const routine = await getRoutine(db, id);
    if (!routine) throw new RoutineRefused("essa rotina não existe");
    return routine;
  }

  return app;
}

function clampLimit(value: string | undefined): number {
  return Math.min(Math.max(Number(value ?? 40) || 40, 1), 500);
}

/** Liga o motor numa porta. `port: 0` escolhe uma livre (para os testes). */
export async function listen(neoterm: Neoterm, port: number) {
  const app = createApp(neoterm);
  const server = await new Promise<ReturnType<typeof serve>>((resolve, reject) => {
    const started = serve({ fetch: app.fetch, hostname: "127.0.0.1", port }, () => resolve(started));
    started.once("error", (error: NodeJS.ErrnoException) =>
      reject(
        error.code === "EADDRINUSE"
          ? new Error(`a porta ${port} já está em uso: o motor já está rodando? Veja com neoterm service status`)
          : error,
      ),
    );
  });
  const actual = (server.address() as AddressInfo).port;
  neoterm.setMcpUrl(`http://127.0.0.1:${actual}/mcp`);
  return { server, port: actual };
}

export async function startDaemon(): Promise<void> {
  // Rodando pelo launchd, a saída vai para ~/.neoterm/daemon.log: cada linha ganha a hora.
  if (!process.stdout.isTTY) stampConsole();
  const connection = connect();
  await applyMigrations(connection);
  const neoterm = new Neoterm(connection.db);
  const { server, port } = await listen(neoterm, DAEMON_PORT);
  await neoterm.start();
  console.log(`motor do neoterm em http://127.0.0.1:${port}  (ctrl+c para parar)`);
  const stop = () => {
    console.log(process.stdout.isTTY ? "\nparando o motor…" : "parando o motor…");
    neoterm.stop();
    server.close();
    connection.close();
    process.exit(0);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

function stampConsole(): void {
  for (const level of ["log", "error"] as const) {
    const write = console[level].bind(console);
    console[level] = (...args: unknown[]) => write(new Date().toISOString(), ...args);
  }
}
