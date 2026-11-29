import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { argOf, fakeCalls, makeAgent, makeFolder, setScript, startNeoterm, type TestNeoterm, waitFor } from "./harness.ts";

const { attention, consults, followups, routines } = await import("../src/db/schema.ts");
const { raiseAttention, resolveGroupAttention } = await import("../src/attention.ts");
const { getGroup } = await import("../src/groups/store.ts");
const { scheduleFollowup } = await import("../src/routines/followups.ts");
const { decideResume, RESUMES_PER_DAY } = await import("../src/routines/resume.ts");
const { ensureAgentRow, mainConversation } = await import("../src/store/conversations.ts");
const { and, eq } = await import("drizzle-orm");

/*
 * A retomada depois do limite do plano: o turno que parou no limite roda de novo sozinho depois da
 * renovação, na mesma sessão, e a rotina parada no limite não conta como falha.
 */

let t: TestNeoterm;
before(async () => {
  t = await startNeoterm();
  for (const slug of ["ana", "bia", "caio", "duda", "eli", "fabi", "gabi", "hugo", "iris"]) await makeAgent(slug, {});
});
after(() => t.close());

/** O aviso de limite como o Claude Code escreve, com a renovação daqui a `minutes` minutos. */
function limitIn(minutes: number): { text: string; resetAt: Date } {
  const resetAt = new Date(Math.floor((Date.now() + minutes * 60_000) / 60_000) * 60_000);
  const clock = new Intl.DateTimeFormat("en-US", { timeZone: "America/Sao_Paulo", hour: "numeric", minute: "2-digit", hour12: true })
    .format(resetAt)
    .replace(/[\s\u202f]?([AP]M)/i, (_, half: string) => half.toLowerCase());
  return { text: `You've hit your 5-hour limit · resets ${clock} (America/Sao_Paulo)`, resetAt };
}
const LIMIT = limitIn(180);
const DUE = new Date(LIMIT.resetAt.getTime() + 60_000);

const resumesOf = async (slug: string) => {
  const row = await ensureAgentRow(t.db, slug);
  return t.db.select().from(followups).where(and(eq(followups.agentId, row.id), eq(followups.kind, "plan_limit")));
};
type Message = { author: string; agent?: string | null; text: string; meta: { notice?: string } };
const messagesOf = async (slug: string) => (await t.api<{ messages: Message[] }>(`/agents/${slug}/messages?limit=200`)).body.messages;
const groupMessages = async (group: string) => (await t.api<{ messages: Message[] }>(`/groups/${group}/messages?limit=200`)).body.messages;
const callsOf = (slug: string) => fakeCalls().filter((call) => call.agent === slug);
const sessionOf = (call: { args: string[] }) => argOf(call as never, "--resume") ?? argOf(call as never, "--session-id");
/** A varredura de 30 s, com o relógio depois da renovação. */
const afterRenewal = () => t.neoterm.scheduler.tick(new Date(DUE.getTime() + 1000));

describe("a regra da retomada", () => {
  const resumeAt = new Date("2026-11-30T02:31:00.000Z");
  it("agenda; junta com a que espera; para depois de 3 em 24 h", () => {
    assert.equal(decideResume({ resumeAt, waiting: false, recent: 0 }), "schedule");
    assert.equal(decideResume({ resumeAt, waiting: true, recent: 1 }), "merge");
    assert.equal(decideResume({ resumeAt, waiting: false, recent: RESUMES_PER_DAY }), "exhausted");
  });
  it("rotina: só se a retomada vier antes do próximo horário dela, e se ela estiver ligada", () => {
    assert.equal(decideResume({ resumeAt, waiting: false, recent: 0, routineNext: new Date("2026-11-30T02:30:00.000Z") }), "routine_next");
    assert.equal(decideResume({ resumeAt, waiting: false, recent: 0, routineNext: new Date("2026-11-30T11:00:00.000Z") }), "schedule");
    assert.equal(decideResume({ resumeAt, waiting: false, recent: 0, routineNext: null }), "routine_next");
  });
});

describe("retomar depois do limite do plano", () => {
  it("conversa direta: avisa, agenda uma retomada só, e depois da renovação continua na mesma sessão", async () => {
    setScript({ ana: [`!erro ${LIMIT.text}`, `!erro ${LIMIT.text}`, "continuei de onde parei"] });
    const first = await t.neoterm.chat("ana", "faz o relatório de novembro");
    assert.equal(first.ok, false);
    // A pessoa escreve de novo antes da renovação: continua uma retomada só, com um aviso só.
    await t.neoterm.chat("ana", "e aí?");
    const [resume, ...others] = await resumesOf("ana");
    assert.equal(others.length, 0);
    assert.deepEqual([resume?.status, resume?.readOnly, resume?.dueAt.toISOString()], ["scheduled", false, DUE.toISOString()]);
    const notices = (await messagesOf("ana")).filter((message) => message.meta.notice === "plan_limit");
    assert.equal(notices.length, 1);
    assert.match(notices[0]!.text, /^O plano do Claude chegou ao limite\. O neoterm retoma esta conversa sozinho (hoje|amanhã) \d\d:\d\d, depois da renovação\.$/);
    // O painel mostra a retomada entre os retornos.
    const dashboard = await t.neoterm.dashboard();
    assert.ok(dashboard.followups.pending >= 1);

    const failed = callsOf("ana").at(-1)!;
    const before = callsOf("ana").length;
    assert.equal((await t.neoterm.scheduler.tick(new Date(DUE.getTime() - 60_000))).followups.length, 0, "antes da renovação, nada roda");
    await afterRenewal();
    await waitFor(async () => (await messagesOf("ana")).at(-1)?.text === "continuei de onde parei");
    const resumed = callsOf("ana")[before]!;
    assert.match(resumed.prompt, /^\[O plano renovou\]\nO seu último turno nesta conversa parou no limite do plano do Claude antes de terminar\. Continue de onde parou/);
    assert.doesNotMatch(resumed.prompt, /Avisos do neoterm/, "o aviso da retomada é para a pessoa, não para o agente");
    assert.equal(sessionOf(resumed), sessionOf(failed), "a mesma sessão, onde o pedido que parou está guardado");
    await waitFor(async () => (await resumesOf("ana"))[0]?.status === "done");
    // Sem o "Retorno agendado de ana" na conversa: o aviso já foi dado quando parou.
    assert.ok(!(await messagesOf("ana")).some((message) => message.text.startsWith("Retorno agendado de ana")));
    setScript({});
  });

  it("se a pessoa retoma a conversa antes, a retomada que sobrou é cancelada", async () => {
    setScript({ bia: [`!erro ${LIMIT.text}`, "respondi agora"] });
    await t.neoterm.chat("bia", "me ajuda com o caixa");
    assert.equal((await resumesOf("bia"))[0]?.status, "scheduled");
    const answer = await t.neoterm.chat("bia", "conseguiu?");
    assert.equal(answer.text, "respondi agora");
    assert.equal((await resumesOf("bia"))[0]?.status, "cancelled");
    setScript({});
  });

  it("se a pessoa retoma a conversa e a retomada já esperava a vez atrás dela, a retomada desiste", async () => {
    setScript({ hugo: [`!erro ${LIMIT.text}`, "!dormir 1500\nrespondi agora, depois da renovação", "não devia rodar"] });
    await t.neoterm.chat("hugo", "me ajuda com a nota fiscal");
    assert.equal((await resumesOf("hugo"))[0]?.status, "scheduled");
    // A pessoa escreve depois da renovação; o relógio pega a retomada com o turno dela em andamento.
    const person = t.neoterm.chat("hugo", "conseguiu?");
    await waitFor(() => t.neoterm.core.engine.running.includes("hugo"));
    await afterRenewal();
    await waitFor(async () => (await resumesOf("hugo"))[0]?.status === "running");
    assert.equal((await person).text, "respondi agora, depois da renovação");
    await waitFor(async () => (await resumesOf("hugo"))[0]?.status === "cancelled");
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.ok(!callsOf("hugo").some((call) => call.prompt.startsWith("[O plano renovou]")), "a retomada não rodou");
    assert.equal((await resumesOf("hugo"))[0]?.status, "cancelled");
    setScript({});
  });

  it("uma rotina que dá certo depois da renovação não cancela a retomada da pessoa", async () => {
    setScript({ iris: [`!erro ${LIMIT.text}`, "rotina feita", "continuei o pedido da pessoa"] });
    await t.neoterm.chat("iris", "organiza as faturas");
    const created = await t.api<{ routine: { id: string } }>("/routines", {
      body: { agent: "iris", title: "rotina", instruction: "confira as filas", cron: "0 8 * * *" },
    });
    await t.db.update(routines).set({ nextRunAt: new Date(Date.now() + 2 * 86_400_000) }).where(eq(routines.id, created.body.routine.id));
    const [routine] = await t.db.select().from(routines).where(eq(routines.id, created.body.routine.id));
    const ran = await t.neoterm.routines.fire(routine!);
    assert.equal(ran?.ok, true);
    assert.equal((await resumesOf("iris"))[0]?.status, "scheduled", "a rotina não é a pessoa");
    await afterRenewal();
    await waitFor(async () => (await messagesOf("iris")).at(-1)?.text === "continuei o pedido da pessoa");
    await t.db.delete(routines).where(eq(routines.id, routine!.id));
    setScript({});
  });

  it("rotina parada no limite não conta como falha, não avisa e, com o próximo horário antes da renovação, não é retomada", async () => {
    const created = await t.api<{ routine: { id: string } }>("/routines", {
      body: { agent: "caio", title: "saude", instruction: "confira o servidor", cron: "*/30 * * * *" },
    });
    assert.equal(created.status, 201);
    const [routine] = await t.db.select().from(routines).where(eq(routines.id, created.body.routine.id));
    setScript({ caio: `!erro ${LIMIT.text}` });
    const outcome = await t.neoterm.routines.fire(routine!);
    assert.equal(outcome?.ok, false);
    const [after] = await t.db.select().from(routines).where(eq(routines.id, routine!.id));
    assert.equal(after?.failureStreak, 0);
    assert.equal((await t.db.select().from(attention).where(eq(attention.routineId, routine!.id))).length, 0);
    assert.ok(!(await messagesOf("caio")).some((message) => message.meta.notice === "routine_failed" || message.meta.notice === "plan_limit"));
    assert.equal((await resumesOf("caio")).length, 0, "o próximo horário, em até 30 min, faz o trabalho");
    // Uma falha de verdade continua contando.
    setScript({ caio: "!erro o servidor não respondeu" });
    await t.neoterm.routines.fire(routine!);
    const [counted] = await t.db.select().from(routines).where(eq(routines.id, routine!.id));
    assert.equal(counted?.failureStreak, 1);
    await t.db.delete(routines).where(eq(routines.id, routine!.id));
    setScript({});
  });

  it("rotina \"só avisa\" com o próximo horário depois da renovação é retomada, e a retomada também só avisa", async () => {
    const created = await t.api<{ routine: { id: string } }>("/routines", {
      body: { agent: "duda", title: "resumo", instruction: "resuma o dia", cron: "0 8 * * *", mode: "notify" },
    });
    await t.db.update(routines).set({ nextRunAt: new Date(Date.now() + 2 * 86_400_000) }).where(eq(routines.id, created.body.routine.id));
    const [routine] = await t.db.select().from(routines).where(eq(routines.id, created.body.routine.id));
    setScript({ duda: [`!erro ${LIMIT.text}`, "resumo do dia"] });
    await t.neoterm.routines.fire(routine!);
    const [resume] = await resumesOf("duda");
    assert.deepEqual([resume?.status, resume?.readOnly], ["scheduled", true]);
    const before = callsOf("duda").length;
    await afterRenewal();
    await waitFor(async () => (await messagesOf("duda")).at(-1)?.text === "resumo do dia");
    const resumed = callsOf("duda")[before]!;
    assert.match(resumed.prompt, /^\[O plano renovou\]/);
    assert.match(resumed.system, /Esta execução só avisa: leia, verifique e informe, sem mudar nada\./);
    await t.db.delete(routines).where(eq(routines.id, routine!.id));
    setScript({});
  });

  it("um pedido para agir na mesma sessão tira o \"só avisa\" da retomada", async () => {
    const created = await t.api<{ routine: { id: string } }>("/routines", {
      body: { agent: "eli", title: "aviso", instruction: "veja os alertas", cron: "0 8 * * *", mode: "notify" },
    });
    await t.db.update(routines).set({ nextRunAt: new Date(Date.now() + 2 * 86_400_000) }).where(eq(routines.id, created.body.routine.id));
    const [routine] = await t.db.select().from(routines).where(eq(routines.id, created.body.routine.id));
    setScript({ eli: `!erro ${LIMIT.text}` });
    await t.neoterm.routines.fire(routine!);
    assert.equal((await resumesOf("eli"))[0]?.readOnly, true);
    await t.neoterm.chat("eli", "corrige o alerta do disco");
    const resumes = await resumesOf("eli");
    assert.equal(resumes.length, 1);
    assert.equal(resumes[0]?.readOnly, false);
    await t.db.delete(followups).where(eq(followups.id, resumes[0]!.id));
    await t.db.delete(routines).where(eq(routines.id, routine!.id));
    setScript({});
  });

  it("grupo: o aviso entra no grupo e, depois da renovação, o agente é acordado no grupo para continuar", async () => {
    await t.api("/groups", { body: { slug: "limite", folder: makeFolder("grupo-limite"), members: ["fabi", "gabi"] } });
    setScript({ fabi: [`!erro ${LIMIT.text}`, "fabi continuou no grupo"] });
    await t.api("/groups/limite/messages", { body: { text: "@fabi revisa o contrato" } });
    await waitFor(async () => (await groupMessages("limite")).some((message) => message.meta.notice === "plan_limit"));
    const notice = (await groupMessages("limite")).find((message) => message.meta.notice === "plan_limit")!;
    assert.match(notice.text, /^O plano do Claude chegou ao limite\. O neoterm retoma o turno de fabi neste grupo sozinho (hoje|amanhã) \d\d:\d\d, depois da renovação\.$/);
    const group = await getGroup(t.db, "limite");
    const [resume] = await resumesOf("fabi");
    assert.equal(resume?.conversationId, group.conversationId);
    await afterRenewal();
    await waitFor(async () => (await groupMessages("limite")).at(-1)?.text === "fabi continuou no grupo");
    const resumed = callsOf("fabi").at(-1)!;
    assert.match(resumed.prompt, /\[O plano renovou\]\nO seu último turno neste grupo parou no limite do plano do Claude antes de terminar\. Continue de onde parou e responda no grupo\./);
    setScript({});
  });

  it("grupo parado no freio na hora da retomada: ela não roda e fica pulada", async () => {
    setScript({ gabi: `!erro ${LIMIT.text}` });
    await t.api("/groups/limite/messages", { body: { text: "@gabi confere o prazo" } });
    await waitFor(async () => (await resumesOf("gabi")).length === 1);
    const group = await getGroup(t.db, "limite");
    await raiseAttention(t.db, t.neoterm.core.bus, { kind: "group_stopped", groupId: group.id, text: "#limite parou" });
    const before = callsOf("gabi").length;
    await afterRenewal();
    await waitFor(async () => (await resumesOf("gabi"))[0]?.status === "skipped");
    assert.equal(callsOf("gabi").length, before);
    await resolveGroupAttention(t.db, t.neoterm.core.bus, group.id);
    setScript({});
  });

  it("no grupo, a retomada que esperava a vez atrás da pessoa também desiste", async () => {
    await t.api("/groups", { body: { slug: "volta", folder: makeFolder("grupo-volta"), members: ["iris", "hugo"] } });
    setScript({ iris: [`!erro ${LIMIT.text}`, "!dormir 1500\nrespondi no grupo", "não devia rodar"] });
    const group = await getGroup(t.db, "volta");
    const inGroup = async () => (await resumesOf("iris")).filter((row) => row.conversationId === group.conversationId);
    await t.api("/groups/volta/messages", { body: { text: "@iris fecha o mês" } });
    await waitFor(async () => (await inGroup())[0]?.status === "scheduled");
    await t.api("/groups/volta/messages", { body: { text: "@iris e aí?" } });
    await waitFor(() => t.neoterm.core.engine.running.includes("iris"));
    await afterRenewal();
    await waitFor(async () => (await inGroup())[0]?.status === "running");
    await waitFor(async () => (await groupMessages("volta")).at(-1)?.text === "respondi no grupo");
    await waitFor(async () => (await inGroup())[0]?.status === "cancelled");
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.ok(!callsOf("iris").some((call) => call.prompt.includes("[O plano renovou]\nO seu último turno neste grupo")), "a retomada não rodou");
    assert.equal((await inGroup())[0]?.status, "cancelled");
    setScript({});
  });

  it("um retorno do próprio agente que para no limite também é retomado", async () => {
    const ana = await ensureAgentRow(t.db, "ana");
    const conversation = await mainConversation(t.db, ana.id);
    const followup = await scheduleFollowup(t.db, { agentId: ana.id, conversationId: conversation.id, minutes: 5, reason: "conferir o build" });
    setScript({ ana: `!erro ${LIMIT.text}` });
    await t.neoterm.routines.fireFollowup(followup);
    const resumes = (await resumesOf("ana")).filter((row) => row.status === "scheduled");
    assert.equal(resumes.length, 1);
    await t.db.delete(followups).where(eq(followups.id, resumes[0]!.id));
    setScript({});
  });

  it("pausado na hora da retomada: ela não roda e fica pulada", async () => {
    setScript({ bia: `!erro ${LIMIT.text}` });
    await t.neoterm.chat("bia", "outra coisa");
    await t.api("/agents/bia/pause", { body: {} });
    const before = callsOf("bia").length;
    await afterRenewal();
    await waitFor(async () => (await resumesOf("bia")).some((row) => row.status === "skipped"));
    assert.equal(callsOf("bia").length, before);
    await t.api("/agents/bia/resume", { body: {} });
    setScript({});
  });

  it(`no máximo ${RESUMES_PER_DAY} retomadas da mesma sessão em 24 h`, async () => {
    const caio = await ensureAgentRow(t.db, "caio");
    const conversation = await mainConversation(t.db, caio.id);
    for (let index = 0; index < RESUMES_PER_DAY; index++) {
      await t.db.insert(followups).values({ agentId: caio.id, conversationId: conversation.id, reason: "retomada anterior", kind: "plan_limit", status: "done", dueAt: new Date() });
    }
    setScript({ caio: `!erro ${LIMIT.text}` });
    await t.neoterm.chat("caio", "e agora?");
    assert.equal((await resumesOf("caio")).filter((row) => row.status === "scheduled").length, 0);
    assert.ok(!(await messagesOf("caio")).some((message) => message.meta.notice === "plan_limit"));
    setScript({});
  });

  it("a consulta parada no limite volta para a fila dela, sem retomada a mais", async () => {
    setScript({ duda: `!erro ${LIMIT.text}`, gabi: `!mcp ask_agent ${JSON.stringify({ agent: "duda", question: "e o limite?" })}` });
    const asked = await t.neoterm.chat("gabi", "pergunta à duda");
    assert.match(asked.text, /Na fila: duda não pôde responder agora porque o plano chegou ao limite/);
    assert.equal((await resumesOf("duda")).filter((row) => row.status === "scheduled").length, 0);
    await t.db.delete(consults).where(eq(consults.question, "e o limite?"));
    setScript({});
  });

  it("os retornos que o agente agenda não contam as retomadas do neoterm nos limites dele", async () => {
    const eli = await ensureAgentRow(t.db, "eli");
    const conversation = await mainConversation(t.db, eli.id);
    // 5 esperando e 20 nas últimas 24 h: os dois limites do agente, se as retomadas contassem.
    for (let index = 0; index < 5; index++) {
      await t.db.insert(followups).values({ agentId: eli.id, conversationId: conversation.id, reason: "retomada", kind: "plan_limit", dueAt: new Date(Date.now() + 3_600_000) });
    }
    for (let index = 0; index < 20; index++) {
      await t.db.insert(followups).values({ agentId: eli.id, conversationId: conversation.id, reason: "retomada", kind: "plan_limit", status: "done", dueAt: new Date() });
    }
    const own = await scheduleFollowup(t.db, { agentId: eli.id, conversationId: conversation.id, minutes: 10, reason: "voltar ao alerta" });
    assert.equal(own.kind, "agent");
    await t.db.delete(followups).where(eq(followups.agentId, eli.id));
  });

  it("a migration só acrescenta as duas colunas aos retornos", () => {
    const migration = readFileSync(new URL("../drizzle/0002_retomada_no_limite.sql", import.meta.url), "utf8");
    const statements = migration.split("--> statement-breakpoint").map((statement) => statement.trim()).filter(Boolean);
    assert.deepEqual(statements, [
      "ALTER TABLE `followups` ADD `kind` text DEFAULT 'agent' NOT NULL;",
      "ALTER TABLE `followups` ADD `read_only` integer DEFAULT false NOT NULL;",
    ]);
  });
});

