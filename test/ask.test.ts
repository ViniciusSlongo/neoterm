import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { compactHookOutputs } from "./compact-hook.ts";
import { fakeCalls, makeAgent, makeFolder, setScript, startNeoterm, type TestNeoterm, waitFor } from "./harness.ts";

const { consults, messages, routines } = await import("../src/db/schema.ts");
const { eq } = await import("drizzle-orm");
const { raiseAttention, resolveGroupAttention } = await import("../src/attention.ts");
const { ASK_WAIT_MS } = await import("../src/agents/ask.ts");
const { getGroup } = await import("../src/groups/store.ts");
const { scheduleFollowup } = await import("../src/routines/followups.ts");
const { findAgentRow } = await import("../src/store/conversations.ts");
const { COMPACT_INSTRUCTIONS } = await import("../src/agents/prompt.ts");

let t: TestNeoterm;
before(async () => {
  t = await startNeoterm({ askWaitMs: 2500 });
  for (const slug of ["ana", "bia", "caio", "duda"]) await makeAgent(slug, { title: `Função de ${slug}` });
});
after(() => t.close());

const ask = (agent: string, question: string) => `!mcp ask_agent ${JSON.stringify({ agent, question })}`;
type Message = { author: string; text: string; createdAt: string; meta: { fromAgent?: string; delivery?: { from: string; title: string } } };
const messagesOf = async (slug: string) => (await t.api<{ messages: Message[] }>(`/agents/${slug}/messages`)).body.messages;
const groupMessagesOf = async (slug: string) => (await t.api<{ messages: Message[] }>(`/groups/${slug}/messages`)).body.messages;
const lastCall = (agent: string) => fakeCalls().filter((call) => call.agent === agent).at(-1)!;

describe("um agente consulta outro (ask_agent)", () => {
  it("a resposta volta para quem perguntou, e a troca fica na conversa do consultado", async () => {
    setScript({ bia: "O saldo de novembro é R$ 42.000." });
    const outcome = await t.neoterm.chat("ana", ask("bia", "Qual o saldo de novembro?"));
    assert.equal(outcome.ok, true);
    assert.match(outcome.text, /\[ask_agent\] bia respondeu:\n\nO saldo de novembro é R\$ 42\.000\./);

    const bia = await messagesOf("bia");
    assert.deepEqual(
      bia.map((message) => [message.author, message.text, message.meta.fromAgent ?? null]),
      [
        ["agent", "Qual o saldo de novembro?", "ana"],
        ["agent", "O saldo de novembro é R$ 42.000.", null],
      ],
    );
    // bia respondeu sabendo quem perguntou, sem poder consultar outros (o ask_agent não aparece para ela).
    const biaCall = lastCall("bia");
    assert.match(biaCall.prompt, /ana, outro agente do neoterm, te consulta/);
    assert.doesNotMatch(biaCall.system, /ask_agent/);
    // A consulta também leva o hook da compactação.
    assert.deepEqual(compactHookOutputs(biaCall.args), [`${COMPACT_INSTRUCTIONS}\n`]);
    // ana sabe quem pode consultar.
    assert.match(lastCall("ana").system, /ask_agent: .*bia \(Função de bia\)/);
    assert.doesNotMatch(lastCall("ana").system, /ask_agent: .*ana \(/);
    // O turno de bia ficou registrado como consulta.
    const { body } = await t.api<{ runs: { trigger: string; status: string }[] }>("/agents/bia/runs");
    assert.equal(body.runs[0]?.trigger, "agent");
    assert.equal(body.runs[0]?.status, "succeeded");
    setScript({});
  });

  it("não consulta a si mesmo nem quem não existe", async () => {
    const self = await t.neoterm.chat("ana", ask("ana", "oi?"));
    assert.match(self.text, /Não deu: você não pode consultar a si mesmo/);
    const nobody = await t.neoterm.chat("ana", ask("zeca", "oi?"));
    assert.match(nobody.text, /não existe agente "zeca"\. Os que existem: bia, caio, duda/);
  });

  it("quem responde uma consulta não consulta mais ninguém (sem cadeia)", async () => {
    const before = fakeCalls().filter((call) => call.agent === "caio").length;
    setScript({ bia: ask("caio", "e você, sabe?") });
    const outcome = await t.neoterm.chat("ana", ask("bia", "Pergunta pro caio pra mim?"));
    assert.match(outcome.text, /bia respondeu:[\s\S]*não pode consultar mais ninguém/);
    assert.equal(fakeCalls().filter((call) => call.agent === "caio").length, before);
    setScript({});
  });

  it("com o consultado pausado, a pergunta entra na fila e vai quando ele volta, sem esperar a varredura", async () => {
    // Quem pergunta é um agente só deste teste: os seguintes procuram a primeira entrega na conversa da ana.
    await makeAgent("gil", {});
    await t.api("/agents/caio/pause", { body: {} });
    setScript({ gil: [ask("caio", "tudo certo?"), "gil recebeu"], caio: "tudo certo" });
    const before = fakeCalls().filter((call) => call.agent === "caio").length;
    const queued = await t.neoterm.chat("gil", "pergunta ao caio");
    assert.match(
      queued.text,
      /\[ask_agent\] Na fila: caio está pausado, e sua pergunta entrou na fila dele\. Ela vai para ele quando ele voltar; a resposta chega nesta conversa e você vai ser acordado para continuar; não pergunte de novo\. Se ela não sair da fila em 24 h, volta para você sem resposta\./,
    );
    await t.neoterm.consults.sweep();
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(fakeCalls().filter((call) => call.agent === "caio").length, before, "nada roda com ele pausado");
    // Os testes não ligam a varredura de 30 s: quem faz a fila andar aqui é a volta dele.
    await t.api("/agents/caio/resume", { body: {} });
    await waitFor(async () => (await messagesOf("gil")).at(-1)?.text === "gil recebeu");
    const delivered = (await messagesOf("gil")).find((message) => message.meta.delivery?.from === "caio" && message.text.includes("tudo certo?"))!;
    assert.equal(delivered.text, "gil perguntou a caio: tudo certo?\n\ncaio respondeu:\n\ntudo certo");
    setScript({});
  });

  it("com o consultado ocupado, a pergunta entra na fila e a chamada volta na hora; a resposta chega depois e acorda quem perguntou", async () => {
    setScript({ duda: ["!dormir 1500\nterminei", "vi a coisa"], ana: [ask("duda", "pode ver uma coisa?"), "obrigada"] });
    const busy = t.neoterm.chat("duda", "trabalha um pouco");
    await waitFor(() => t.neoterm.core.engine.running.includes("duda"));
    const started = Date.now();
    const queued = await t.neoterm.chat("ana", "pergunta à duda");
    assert.ok(Date.now() - started < 1500, "voltou sem esperar o turno da duda");
    assert.match(
      queued.text,
      /\[ask_agent\] Na fila: duda está ocupado agora, e sua pergunta entrou na fila dele\. Ela vai para ele quando ele ficar livre; a resposta chega nesta conversa e você vai ser acordado para continuar; não pergunte de novo\./,
    );
    const [row] = await t.db.select().from(consults).where(eq(consults.question, "pode ver uma coisa?"));
    assert.equal(row?.status, "queued");
    await busy;
    // Livre, a duda responde na conversa dela, depois do turno em que estava.
    await waitFor(async () => (await messagesOf("duda")).at(-1)?.text === "vi a coisa");
    assert.deepEqual(
      (await messagesOf("duda")).slice(-3).map((message) => [message.text, message.meta.fromAgent ?? null]),
      [
        ["terminei", null],
        ["pode ver uma coisa?", "ana"],
        ["vi a coisa", null],
      ],
    );
    // A resposta entra na conversa da ana e a acorda.
    const delivered = await waitFor(async () => (await messagesOf("ana")).find((message) => message.meta.delivery?.from === "duda"));
    assert.equal(delivered.text, "ana perguntou a duda: pode ver uma coisa?\n\nduda respondeu:\n\nvi a coisa");
    await waitFor(async () => (await messagesOf("ana")).at(-1)?.text === "obrigada");
    assert.match(lastCall("ana").prompt, /^\[Resposta de duda à sua consulta pelo ask_agent\]\n\nVocê perguntou: pode ver uma coisa\?\n\nduda respondeu:\n\nvi a coisa\n\n/);
    const [done] = await t.db.select().from(consults).where(eq(consults.question, "pode ver uma coisa?"));
    assert.deepEqual([done?.status, done?.delivery], ["answered", "done"]);
    setScript({});
  });

  it("a espera fica abaixo do corte de 60 s do Claude Code de quem chama, com folga", () => {
    assert.ok(ASK_WAIT_MS <= 50_000, `ASK_WAIT_MS = ${ASK_WAIT_MS}`);
  });

  it("se o consultado falha dentro da espera, a chamada diz que não deu, e nada é entregue depois", async () => {
    setScript({ bia: "!falhar quebrou na hora" });
    const outcome = await t.neoterm.chat("ana", ask("bia", "funciona?"));
    assert.match(outcome.text, /\[ask_agent\] Sem resposta: bia não conseguiu responder: .*quebrou na hora/);
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.ok(!(await messagesOf("ana")).some((message) => message.meta.delivery?.from === "bia"));
    setScript({});
  });

  it("dentro da espera, a resposta volta na chamada e não é entregue de novo", async () => {
    setScript({ bia: "!dormir 300\nresposta rápida" });
    const outcome = await t.neoterm.chat("ana", ask("bia", "foi rápido?"));
    assert.match(outcome.text, /\[ask_agent\] bia respondeu:\n\nresposta rápida/);
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.ok(!(await messagesOf("ana")).some((message) => message.meta.delivery?.from === "bia"), "nada para entregar depois");
    setScript({});
  });

  it("passada a espera, a chamada volta dizendo que a resposta está a caminho; ela chega a quem perguntou, que é acordado", async () => {
    setScript({ caio: "!dormir 4500\nresposta demorada" });
    const asked = Date.now();
    const outcome = await t.neoterm.chat("ana", ask("caio", "isso demora?"));
    assert.ok(Date.now() - asked < 4500, "a chamada volta antes de o caio terminar");
    assert.match(outcome.text, /\[ask_agent\] Resposta a caminho: caio ainda está trabalhando nisso\. A resposta vai chegar nesta conversa quando ele terminar, e você vai ser acordado/);
    // Na conversa, para a pessoa ler: uma nota em terceira pessoa, que mostra de quem é.
    const delivered = await waitFor(async () => (await messagesOf("ana")).find((message) => message.meta.delivery?.from === "caio"), 10_000);
    assert.equal(delivered.meta.delivery?.title, "Resposta de caio à consulta de ana");
    assert.equal(delivered.text, "ana perguntou a caio: isso demora?\n\ncaio respondeu:\n\nresposta demorada");
    // ana é acordada em segunda pessoa, com a pergunta e a resposta no prompt, sem a nota repetida nos avisos.
    const wake = await waitFor(() => fakeCalls().find((call) => call.agent === "ana" && call.prompt.startsWith("[Resposta de caio à sua consulta pelo ask_agent]")));
    assert.equal(
      wake.prompt,
      "[Resposta de caio à sua consulta pelo ask_agent]\n\nVocê perguntou: isso demora?\n\ncaio respondeu:\n\nresposta demorada\n\nContinue o que dependia disso e diga para a pessoa o que fez.",
    );
    const list = await waitFor(async () => {
      const all = await messagesOf("ana");
      return all.at(-1)?.text.startsWith("eco: Continue o que dependia disso") ? all : undefined;
    });
    // Na conversa: a resposta da ana, a nota, a resposta ao ser acordada.
    assert.deepEqual(
      list.slice(-3).map((message) => (message.meta.delivery ? "entrega" : message.author)),
      ["agent", "entrega", "agent"],
    );
    const runs = (await t.api<{ runs: { trigger: string }[] }>("/agents/ana/runs")).body.runs;
    assert.equal(runs[0]?.trigger, "followup");
    assert.doesNotMatch(wake.system, /só avisa/);
    setScript({});
  });

  it("a continuação de uma rotina que só avisa também só avisa", async () => {
    const created = await t.api<{ routine: { id: string } }>("/routines", {
      body: { agent: "ana", title: "aviso", instruction: "pergunte ao caio", cron: "0 9 * * *", mode: "notify" },
    });
    assert.equal(created.status, 201);
    const [routine] = await t.db.select().from(routines).where(eq(routines.id, created.body.routine.id));
    setScript({ ana: [ask("caio", "tudo em ordem?"), "avisado"], caio: "!dormir 3500\ntudo em ordem" });
    const start = fakeCalls().length;
    await t.neoterm.routines.fire(routine!);
    const wake = await waitFor(() => fakeCalls().slice(start).find((call) => call.agent === "ana" && call.prompt.startsWith("[Resposta de caio à sua consulta pelo ask_agent]")), 10_000);
    assert.match(wake.system, /Esta execução só avisa: leia, verifique e informe, sem mudar nada\./);
    await waitFor(async () => (await messagesOf("ana")).at(-1)?.text === "avisado");
    setScript({});
  });

  it("se quem perguntou ainda está no turno em que perguntou, a resposta é entregue logo depois dele", async () => {
    setScript({
      duda: [`${ask("caio", "e esse?")}\n!dormir 3000\nsegui fazendo outra coisa`, "recebi a resposta"],
      caio: "!dormir 4000\noutra resposta demorada",
    });
    const outcome = await t.neoterm.chat("duda", "pergunta ao caio");
    assert.match(outcome.text, /Resposta a caminho[\s\S]*segui fazendo outra coisa/);
    // caio terminou antes da duda: a entrega esperou o turno dela acabar.
    const caioAnswer = (await messagesOf("caio")).find((message) => message.text === "outra resposta demorada");
    const dudaTurn = (await messagesOf("duda")).find((message) => message.text.endsWith("segui fazendo outra coisa"));
    assert.ok(caioAnswer && dudaTurn && caioAnswer.createdAt < dudaTurn.createdAt, "o caio respondeu com a duda ainda no turno");
    await waitFor(async () => (await messagesOf("duda")).at(-1)?.text === "recebi a resposta");
    const list = await messagesOf("duda");
    assert.equal(list.at(-2)?.meta.delivery?.from, "caio");
    assert.match(list.at(-2)!.text, /caio respondeu:\n\noutra resposta demorada/);
    setScript({});
  });

  it("se o consultado falha depois da espera, a falha é entregue do mesmo jeito", async () => {
    setScript({ caio: "!dormir 3500\n!falhar caiu no meio" });
    const start = fakeCalls().length;
    const outcome = await t.neoterm.chat("bia", ask("caio", "vai dar certo?"));
    assert.match(outcome.text, /Resposta a caminho/);
    const delivered = await waitFor(async () => (await messagesOf("bia")).find((message) => message.meta.delivery?.from === "caio"), 10_000);
    assert.equal(delivered.meta.delivery?.title, "caio não conseguiu responder à consulta de bia");
    assert.match(delivered.text, /^bia perguntou a caio: vai dar certo\?\n\nErro: caiu no meio/);
    const wake = await waitFor(() => fakeCalls().slice(start).find((call) => call.agent === "bia" && call.prompt.startsWith("[caio não conseguiu responder à sua consulta]")));
    assert.match(wake.prompt, /^\[caio não conseguiu responder à sua consulta\]\n\nVocê perguntou: vai dar certo\?\n\nErro: caiu no meio/);
    setScript({});
  });

  it("quem perguntou pausado quando a resposta chega: ela fica na conversa, sem turno, e ele a lê no próximo", async () => {
    setScript({ caio: "!dormir 3500\nresposta para quem pausou" });
    const outcome = await t.neoterm.chat("bia", ask("caio", "e agora?"));
    assert.match(outcome.text, /Resposta a caminho/);
    await t.api("/agents/bia/pause", { body: {} });
    const before = fakeCalls().filter((call) => call.agent === "bia").length;
    await waitFor(async () => (await messagesOf("bia")).some((message) => message.text.includes("resposta para quem pausou")), 10_000);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(fakeCalls().filter((call) => call.agent === "bia").length, before);
    // Retomada, a próxima conversa leva a resposta entre os avisos.
    await t.api("/agents/bia/resume", { body: {} });
    setScript({});
    await t.neoterm.chat("bia", "e aí, qual foi a resposta do caio?");
    assert.match(lastCall("bia").prompt, /^\[Avisos do neoterm desde a sua última resposta\]\n- bia perguntou a caio: e agora\?\n\ncaio respondeu:\n\nresposta para quem pausou\n\ne aí, qual foi a resposta do caio\?$/);
  });

  it("quem perguntou excluído, ou excluído e criado de novo com o mesmo nome: a resposta é descartada", async () => {
    await makeAgent("eva", {});
    setScript({ caio: "!dormir 3500\nresposta para quem saiu" });
    const outcome = await t.neoterm.chat("eva", ask("caio", "ainda vale?"));
    assert.match(outcome.text, /Resposta a caminho/);
    assert.equal((await t.api("/agents/eva", { method: "DELETE", body: { confirm: true } })).status, 200);
    await makeAgent("eva", {});
    const before = fakeCalls().filter((call) => call.agent === "eva").length;
    await waitFor(async () => (await messagesOf("caio")).some((message) => message.text === "resposta para quem saiu"), 10_000);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(fakeCalls().filter((call) => call.agent === "eva").length, before, "a eva nova não é acordada");
    const delivered = (await t.db.select().from(messages)).filter((message) => message.meta.delivery && message.text.includes("ainda vale?"));
    assert.equal(delivered.length, 0);
    setScript({});
  });

  it("num grupo, a nota entra no grupo para todos e o turno de grupo acorda quem perguntou", async () => {
    await t.api("/groups", { body: { slug: "consulta", folder: makeFolder("grupo-consulta"), members: ["ana", "duda"] } });
    setScript({ ana: [ask("caio", "pode olhar o grupo?"), "vi a resposta no grupo"], caio: "!dormir 4000\nolhei", duda: "li tudo" });
    const start = fakeCalls().length;
    await t.api("/groups/consulta/messages", { body: { text: "@ana pergunta ao caio" } });
    const wake = await waitFor(() => fakeCalls().slice(start).find((call) => call.agent === "ana" && call.prompt.includes("[Resposta de caio à sua consulta pelo ask_agent]")), 15_000);
    // A resposta vem nas mensagens novas do grupo, e o chamado aponta para ela, sem repetir o texto.
    assert.match(wake.prompt, /\[neoterm · \d\d:\d\d\] ana perguntou a caio: pode olhar o grupo\?\n\ncaio respondeu:\n\nolhei\n\n\[Resposta de caio à sua consulta pelo ask_agent\]\nEstá nas mensagens novas acima\. Continue o que dependia disso e responda no grupo\.$/);
    assert.equal(wake.prompt.match(/caio respondeu/g)?.length, 1);
    await waitFor(async () => (await groupMessagesOf("consulta")).at(-1)?.text === "vi a resposta no grupo");
    const group = await groupMessagesOf("consulta");
    assert.deepEqual(
      group.slice(-3).map((message) => (message.meta.delivery ? "entrega" : message.author)),
      ["agent", "entrega", "agent"],
    );
    // Os colegas leem quem perguntou o quê, em terceira pessoa.
    await t.api("/groups/consulta/messages", { body: { text: "@duda resume" } });
    await waitFor(async () => (await groupMessagesOf("consulta")).at(-1)?.text === "li tudo");
    const duda = fakeCalls().filter((call) => call.agent === "duda").at(-1)!;
    assert.match(duda.prompt, /\[neoterm · \d\d:\d\d\] ana perguntou a caio: pode olhar o grupo\?/);
    assert.doesNotMatch(duda.prompt, /Você perguntou/);
    setScript({});
  });

  it("num grupo, quem perguntou pausado: a nota fica no grupo e ele a lê quando volta a falar", async () => {
    setScript({ ana: ask("caio", "e o outro?"), caio: "!dormir 3500\nolhei o outro" });
    await t.api("/groups/consulta/messages", { body: { text: "@ana pergunta de novo ao caio" } });
    await waitFor(async () => (await groupMessagesOf("consulta")).at(-1)?.text.includes("Resposta a caminho"), 8000);
    await t.api("/agents/ana/pause", { body: {} });
    const before = fakeCalls().filter((call) => call.agent === "ana").length;
    await waitFor(async () => (await groupMessagesOf("consulta")).some((message) => message.text.includes("olhei o outro")), 10_000);
    await waitFor(async () => (await groupMessagesOf("consulta")).at(-1)?.text === "ana está pausado e não respondeu.");
    assert.equal(fakeCalls().filter((call) => call.agent === "ana").length, before);
    await t.api("/agents/ana/resume", { body: {} });
    setScript({ ana: "agora vi" });
    await t.api("/groups/consulta/messages", { body: { text: "@ana e aí?" } });
    await waitFor(async () => (await groupMessagesOf("consulta")).at(-1)?.text === "agora vi");
    assert.match(lastCall("ana").prompt, /ana perguntou a caio: e o outro\?\n\ncaio respondeu:\n\nolhei o outro/);
    setScript({});
  });

  it("num grupo, a continuação de uma rotina que só avisa também só avisa", async () => {
    const created = await t.api<{ routine: { id: string } }>("/routines", {
      body: { agent: "ana", group: "consulta", title: "aviso no grupo", instruction: "pergunte ao caio", cron: "0 9 * * *", mode: "notify" },
    });
    assert.equal(created.status, 201);
    const [routine] = await t.db.select().from(routines).where(eq(routines.id, created.body.routine.id));
    setScript({ ana: [ask("caio", "e no grupo?"), "avisado no grupo"], caio: "!dormir 3500\ntudo certo no grupo" });
    const start = fakeCalls().length;
    await t.neoterm.routines.fire(routine!);
    const wake = await waitFor(() => fakeCalls().slice(start).find((call) => call.agent === "ana" && call.prompt.includes("[Resposta de caio à sua consulta pelo ask_agent]")), 10_000);
    assert.match(wake.system, /Esta execução só avisa: leia, verifique e informe, sem mudar nada\./);
    await waitFor(async () => (await groupMessagesOf("consulta")).at(-1)?.text === "avisado no grupo");
    setScript({});
  });

  it("num grupo, quem perguntou excluído e criado de novo com o mesmo nome não recebe a resposta", async () => {
    await makeAgent("lia", {});
    await t.api("/groups", { body: { slug: "recria", folder: makeFolder("grupo-recria"), members: ["lia", "duda"] } });
    setScript({ lia: ask("caio", "e a lia antiga?"), caio: "!dormir 4000\nresposta para a lia antiga" });
    await t.api("/groups/recria/messages", { body: { text: "@lia pergunta ao caio" } });
    await waitFor(async () => (await groupMessagesOf("recria")).at(-1)?.text.includes("Resposta a caminho"), 8000);
    // A resposta já está no grupo; o turno acaba logo depois (excluir no meio dele é recusado).
    await waitFor(() => !t.neoterm.core.engine.running.includes("lia"));
    assert.equal((await t.api("/agents/lia", { method: "DELETE", body: { confirm: true } })).status, 200);
    await makeAgent("lia", {});
    assert.equal((await t.api("/groups/recria/members", { body: { agent: "lia" } })).status, 200);
    const start = fakeCalls().length;
    await waitFor(async () => (await messagesOf("caio")).some((message) => message.text === "resposta para a lia antiga"), 10_000);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.ok(!fakeCalls().slice(start).some((call) => call.agent === "lia"), "a lia nova não é acordada");
    assert.ok(!(await groupMessagesOf("recria")).some((message) => message.meta.delivery), "e a nota não entra");
    setScript({});
  });

  it("num grupo que para no freio enquanto a entrega espera a vez, a nota fica e ninguém é acordado", async () => {
    const group = await getGroup(t.db, "consulta");
    setScript({ ana: [ask("caio", "e o freio?"), "!dormir 3500\nana na direta"], caio: "!dormir 4500\nolhei o freio" });
    const start = fakeCalls().length;
    await t.api("/groups/consulta/messages", { body: { text: "@ana pergunta ao caio do freio" } });
    await waitFor(async () => (await groupMessagesOf("consulta")).at(-1)?.text.includes("Resposta a caminho"), 8000);
    // A ana vai para a conversa direta; a resposta do caio chega e espera a ana ficar livre.
    const direct = t.neoterm.chat("ana", "trabalha na direta");
    await waitFor(async () => (await messagesOf("caio")).some((message) => message.text === "olhei o freio"), 8000);
    assert.ok(t.neoterm.core.engine.running.includes("ana"), "a ana ainda estava na conversa direta");
    await raiseAttention(t.db, t.neoterm.core.bus, { kind: "group_stopped", groupId: group.id, text: "#consulta parou" });
    await direct;
    await waitFor(async () => (await groupMessagesOf("consulta")).some((message) => message.meta.delivery && message.text.includes("olhei o freio")), 8000);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.ok(!fakeCalls().slice(start).some((call) => call.agent === "ana" && call.prompt.includes("[Resposta de caio à sua consulta")), "ninguém é acordado no grupo parado");
    await resolveGroupAttention(t.db, t.neoterm.core.bus, group.id);
    setScript({});
  });

  it("num grupo parado no freio, a nota fica e ninguém é acordado até a pessoa escrever", async () => {
    const group = await getGroup(t.db, "consulta");
    await raiseAttention(t.db, t.neoterm.core.bus, { kind: "group_stopped", groupId: group.id, text: "#consulta parou" });
    setScript({ duda: ask("caio", "e depois?"), caio: "!dormir 3500\nolhei depois" });
    // duda pergunta num retorno agendado no grupo (a pessoa escrever soltaria o freio).
    const dudaRow = await findAgentRow(t.db, "duda");
    const followup = await scheduleFollowup(t.db, { agentId: dudaRow!.id, conversationId: group.conversationId, minutes: 5, reason: "perguntar ao caio" });
    await t.neoterm.routines.fireFollowup(followup);
    const before = fakeCalls().filter((call) => call.agent === "duda").length;
    await waitFor(async () => (await groupMessagesOf("consulta")).some((message) => message.meta.delivery && message.text.includes("olhei depois")), 10_000);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(fakeCalls().filter((call) => call.agent === "duda").length, before, "o grupo parado não volta a falar sozinho");
    setScript({});
  });
});
