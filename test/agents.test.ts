import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { compactHookOutputs } from "./compact-hook.ts";
import { argOf, FAKE_STATE, fakeCalls, HOME, makeAgent, makeFolder, ROOT, startNeoterm, type TestNeoterm, waitFor } from "./harness.ts";

const { isAgentSlug, REVIEWER_NAME } = await import("../src/agents/identity.ts");
const { reviewerSlug } = await import("../src/review/reviews.ts");
const { COMPACT_INSTRUCTIONS } = await import("../src/agents/prompt.ts");

let t: TestNeoterm;
before(async () => {
  t = await startNeoterm();
});
after(() => t.close());

const lastCall = (agent: string) => fakeCalls().filter((call) => call.agent === agent).at(-1)!;

describe("conversa com um agente", () => {
  it("responde, guarda a conversa e continua a mesma sessão", async () => {
    await makeAgent("ana", { name: "Ana", title: "Pesquisa" });
    const first = await t.neoterm.chat("ana", "oi, tudo bem?");
    assert.equal(first.ok, true);
    assert.equal(first.text, "eco: oi, tudo bem?");
    const second = await t.neoterm.chat("ana", "!sessao");
    assert.equal(second.text, "sessão com 2 mensagens");

    const { body } = await t.api<{ messages: { author: string; text: string }[] }>("/agents/ana/messages");
    assert.deepEqual(
      body.messages.map((message) => [message.author, message.text]),
      [
        ["person", "oi, tudo bem?"],
        ["agent", "eco: oi, tudo bem?"],
        ["person", "!sessao"],
        ["agent", "sessão com 2 mensagens"],
      ],
    );
  });

  it("roda com a identidade, sem pedir permissão e com as ferramentas do neoterm", () => {
    const call = lastCall("Ana");
    assert.match(call.system, /<identity>\nVocê é Ana, Pesquisa\./);
    assert.match(call.system, /A pessoa está acompanhando/);
    assert.ok(call.args.includes("--dangerously-skip-permissions"));
    assert.ok(!call.args.includes("--tools"), "todas as ferramentas");
    assert.match(argOf(call, "--mcp-config") ?? "", /"Authorization":"Bearer [0-9a-f]{48}"/);
    assert.equal(argOf(call, "--resume") !== undefined, true);
    assert.equal(call.cwd, realpathSync(join(ROOT, "repos", "ana")), "roda na pasta dele");
  });

  it("guarda o que o agente fez no caminho, inclusive o que foi negado", async () => {
    const outcome = await t.neoterm.chat("ana", "!ferramenta Read dados.csv\n!negado Edit /srv/x.txt\nfeito");
    assert.equal(outcome.ok, true);
    const { body } = await t.api<{ messages: { parts: unknown[] }[] }>("/agents/ana/messages?limit=1");
    assert.deepEqual(body.messages[0]?.parts, [
      { type: "tool", id: "toolu_1", name: "Read", detail: "dados.csv" },
      {
        type: "tool",
        id: "toolu_2",
        name: "Edit",
        detail: "/srv/x.txt",
        error: "File is in a directory that is denied by your permission settings.",
      },
      { type: "text", text: "eco: feito" },
    ]);
  });

  it("começa outra sessão quando a guardada sumiu do Claude Code", async () => {
    rmSync(join(FAKE_STATE, "sessions"), { recursive: true, force: true });
    const outcome = await t.neoterm.chat("ana", "!sessao");
    assert.equal(outcome.ok, true);
    assert.equal(outcome.text, "sessão com 1 mensagens");
  });

  it("registra a falha do claude como execução que falhou", async () => {
    const outcome = await t.neoterm.chat("ana", "!falhar o claude caiu");
    assert.equal(outcome.ok, false);
    assert.match(outcome.error ?? "", /o claude caiu/);
    const { body } = await t.api<{ runs: { status: string; error: string }[] }>("/agents/ana/runs?limit=1");
    assert.equal(body.runs[0]?.status, "failed");
  });

  it("transmite o turno por SSE e avisa pelo /events", async () => {
    const seen: string[] = [];
    const controller = new AbortController();
    const events = fetch(`${t.base}/events`, { signal: controller.signal }).then(async (response) => {
      const decoder = new TextDecoder();
      for await (const chunk of response.body!) {
        const text = decoder.decode(chunk);
        for (const match of text.matchAll(/event: (\w+)/g)) seen.push(match[1]!);
        if (seen.includes("turn") && seen.includes("changed")) break;
      }
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const response = await fetch(`${t.base}/agents/ana/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "pelo http" }),
    });
    const stream = await response.text();
    assert.match(stream, /event: start/);
    assert.match(stream, /event: text\ndata: \{"type":"text","text":"eco: pelo http"\}/);
    assert.match(stream, /event: done/);
    await events;
    controller.abort();
    assert.ok(seen.includes("turn"));
  });

  it("recusa agente que não existe com 404", async () => {
    const { status, body } = await t.api("/agents/ninguem/messages", { body: { text: "oi" } });
    assert.equal(status, 404);
    assert.match(String(body.error), /não existe agente/);
  });

  it("um agente faz um turno por vez", async () => {
    await makeAgent("lento");
    const started = Date.now();
    const [a, b] = await Promise.all([t.neoterm.chat("lento", "!dormir 300\num"), t.neoterm.chat("lento", "!dormir 300\ndois")]);
    assert.ok(a.ok && b.ok);
    assert.ok(Date.now() - started >= 600, "o segundo esperou o primeiro");
  });
});

describe("pastas do escopo", () => {
  it("criar exige pelo menos uma pasta, e ela tem que existir", async () => {
    const missing = await t.api("/agents", { body: { slug: "sempasta", role: "x" } });
    assert.equal(missing.status, 400);
    assert.match(String(missing.body.error), /escolha pelo menos uma pasta/);
    const empty = await t.api("/agents", { body: { slug: "vazio", role: "x", folders: [] } });
    assert.equal(empty.status, 422);
    assert.match(String(empty.body.error), /escolha pelo menos uma pasta/);
    const ghost = await t.api("/agents", { body: { slug: "fantasma", role: "x", folders: [join(ROOT, "nao-existe")] } });
    assert.equal(ghost.status, 422);
    assert.match(String(ghost.body.error), /não existe/);
    const relative = await t.api("/agents", { body: { slug: "relativo", role: "x", folders: ["pastas/x"] } });
    assert.equal(relative.status, 422);
    assert.match(String(relative.body.error), /caminho completo/);
    assert.ok(!existsSync(join(HOME, "agents", "fantasma")), "recusado não deixa pasta para trás");
  });

  it("cria com as pastas, grava no AGENT.md e roda na primeira", async () => {
    const crm = makeFolder("crm");
    const docs = makeFolder("docs");
    const created = await t.api<{ agent: { workspace: string } }>("/agents", {
      body: { slug: "dev", role: "Programa o CRM.", folders: [crm, docs] },
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.agent.workspace, realpathSync(crm));
    const file = readFileSync(join(HOME, "agents", "dev", "AGENT.md"), "utf8");
    assert.match(file, new RegExp(`folders:\\n  - "${realpathSync(crm)}"\\n  - "${realpathSync(docs)}"\\n---`));
    assert.ok(!existsSync(join(HOME, "agents", "dev", "workspace")), "sem workspace/ quando tem pastas");
    await t.neoterm.chat("dev", "oi");
    const call = lastCall("dev");
    assert.equal(call.cwd, realpathSync(crm));
    assert.equal(argOf(call, "--add-dir"), realpathSync(docs));
    const state = await t.neoterm.state();
    assert.deepEqual(state.agents.find((agent) => agent.slug === "dev")?.folders, [realpathSync(crm), realpathSync(docs)]);
  });

  it("se uma pasta sumir, o agente vira um problema, sem derrubar os outros", async () => {
    const folder = makeFolder("temporaria");
    await makeAgent("efemero", { folders: [folder] });
    rmSync(folder, { recursive: true });
    const state = await t.neoterm.state();
    assert.match(state.problems.find((problem) => problem.slug === "efemero")?.error ?? "", /não existe mais/);
    assert.ok(state.agents.some((agent) => agent.slug === "ana"));
    mkdirSync(folder);
  });

  it("num grupo, roda na pasta do projeto e leva as pastas dele junto", async () => {
    await makeAgent("front", { folders: [makeFolder("web")] });
    const folder = makeFolder("projeto-grupo");
    const created = await t.api("/groups", { body: { slug: "lancamento", folder, members: ["front"] } });
    assert.equal(created.status, 201);
    await t.api("/groups/lancamento/messages", { body: { text: "começa" } });
    await waitFor(() => fakeCalls().some((call) => call.agent === "front"));
    const call = lastCall("front");
    assert.equal(call.cwd, realpathSync(folder));
    assert.equal(argOf(call, "--add-dir"), realpathSync(join(ROOT, "repos", "web")));
  });

  it("excluir o agente não mexe nas pastas dele", async () => {
    const folder = makeFolder("intocavel");
    writeFileSync(join(folder, "codigo.ts"), "export {}");
    await makeAgent("passageiro", { folders: [folder] });
    await t.api("/agents/passageiro", { method: "DELETE", body: { confirm: true } });
    assert.ok(existsSync(join(folder, "codigo.ts")));
  });

  it("um grupo não aceita pasta relativa: o motor não sabe de onde ela é", async () => {
    const response = await t.api("/groups", { body: { slug: "relativo", folder: "algum/lugar", members: ["ana"] } });
    assert.equal(response.status, 422);
    assert.match(String(response.body.error), /caminho completo/);
  });
});

describe("ciclo de vida", () => {
  it("pausa e retoma", async () => {
    await makeAgent("pausavel");
    await t.api("/agents/pausavel/pause", { body: {} });
    let state = await t.neoterm.state();
    assert.equal(state.agents.find((agent) => agent.slug === "pausavel")?.state, "paused");
    // A conversa com a pessoa continua mesmo pausado.
    assert.equal((await t.neoterm.chat("pausavel", "oi")).ok, true);
    await t.api("/agents/pausavel/resume", { body: {} });
    state = await t.neoterm.state();
    assert.equal(state.agents.find((agent) => agent.slug === "pausavel")?.state, "idle");
  });

  it("recomeçar mostra o plano e só apaga com confirmação", async () => {
    await makeAgent("zerar");
    await t.neoterm.chat("zerar", "primeira");
    await t.neoterm.chat("zerar", '!mcp remember {"fact":"gosta de café"}');
    await t.api("/routines", { body: { agent: "zerar", title: "diaria", instruction: "faça", cron: "0 9 * * *" } });
    const plan = await t.api<{ plan: Record<string, unknown> }>("/agents/zerar/reset");
    assert.deepEqual(plan.body.plan, { conversations: 1, messages: 4, routines: 1, followups: 0, groupSessions: 0, memory: true });
    assert.equal((await t.api("/agents/zerar/reset", { body: {} })).status, 400);
    const done = await t.api("/agents/zerar/reset", { body: { confirm: true } });
    assert.equal(done.status, 200);
    const again = await t.api<{ plan: Record<string, unknown> }>("/agents/zerar/reset");
    assert.deepEqual(again.body.plan, { conversations: 0, messages: 0, routines: 0, followups: 0, groupSessions: 0, memory: false });
    assert.ok(existsSync(join(HOME, "agents", "zerar", "AGENT.md")), "a identidade fica");
  });

  it("excluir manda para a lixeira e libera o nome", async () => {
    await makeAgent("sair");
    await t.neoterm.chat("sair", "oi");
    const removed = await t.api<{ trash: string }>("/agents/sair", { method: "DELETE", body: { confirm: true } });
    assert.equal(removed.status, 200);
    assert.ok(existsSync(join(removed.body.trash, "AGENT.md")));
    assert.ok(!existsSync(join(HOME, "agents", "sair")));
    assert.ok(readdirSync(join(HOME, "trash")).some((name) => name.startsWith("sair-")));
    await makeAgent("sair");
    const { body } = await t.api<{ messages: unknown[] }>("/agents/sair/messages");
    assert.equal(body.messages.length, 0, "o novo agente começa do zero");
  });
});

describe("AGENT.md", () => {
  it("lê o AGENT.md do jeito antigo, com ferramentas e pastas em objeto", async () => {
    await makeAgent("antigo");
    const folder = makeFolder("antigo-dados");
    writeFileSync(
      join(HOME, "agents", "antigo", "AGENT.md"),
      `---\nname: Antigo\ntools: [Read]\nunattended: [Read]\nfolders:\n  - path: ${folder}\n    write: false\n---\nFaz coisas.`,
    );
    const { body } = await t.api<{ agent: { folders: string[] } }>("/agents/antigo");
    assert.deepEqual(body.agent.folders, [realpathSync(folder)]);
  });

  it("um AGENT.md quebrado aparece como problema, sem derrubar a lista", async () => {
    await makeAgent("quebrado");
    writeFileSync(join(HOME, "agents", "quebrado", "AGENT.md"), "---\nname: [\n---\nx");
    const state = await t.neoterm.state();
    assert.ok(state.problems.some((problem) => problem.slug === "quebrado"));
    rmSync(join(HOME, "agents", "quebrado"), { recursive: true });
  });
});

describe("o nome dos revisores", () => {
  // revisor-<n> é a marca dos processos do revisor da revisão n, que o neoterm encerra quando a rodada
  // termina: um agente com esse nome teria os processos dele encerrados junto.
  it("criar um agente com o nome de um revisor é recusado, com o motivo; os nomes parecidos valem", async () => {
    const folder = makeFolder("revisores");
    for (const [slug, review] of [["revisor-3", 3], ["revisor-03", 3], ["revisor-120", 120]] as const) {
      const refused = await t.api("/agents", { body: { slug, role: "x", folders: [folder] } });
      assert.equal(refused.status, 422, slug);
      assert.equal(refused.body.error, `o nome ${slug} é reservado: é a marca dos processos do revisor da revisão ${review}. Escolha outro nome.`);
      assert.ok(!existsSync(join(HOME, "agents", slug)), "recusado não deixa pasta para trás");
    }
    const similar = ["revisor", "revisor-de-codigo", "revisor-3a", "meu-revisor-3"];
    for (const slug of similar) {
      const created = await t.api("/agents", { body: { slug, role: "x", folders: [folder] } });
      assert.equal(created.status, 201, slug);
    }
    const { body } = await t.api<{ agents: { slug: string }[] }>("/agents");
    const listed = body.agents.map((agent) => agent.slug);
    assert.deepEqual(similar.filter((slug) => !listed.includes(slug)), [], "os parecidos estão na lista");
  });

  it("uma pasta com o nome de um revisor, criada à mão, não vira agente: fora da lista e sem turno", async () => {
    const folder = makeFolder("revisor-a-mao");
    const file = join(HOME, "agents", "revisor-7", "AGENT.md");
    const source = `---\nname: Revisor\nfolders:\n  - ${folder}\n---\nRevisa.`;
    mkdirSync(join(HOME, "agents", "revisor-7"), { recursive: true });
    writeFileSync(file, source);
    try {
      const { body } = await t.api<{ agents: { slug: string }[]; problems: { slug: string }[] }>("/agents");
      assert.ok(!body.agents.some((agent) => agent.slug === "revisor-7"), "fora da lista");
      assert.ok(!body.problems.some((problem) => problem.slug === "revisor-7"), "nem como problema");
      const calls = fakeCalls().length;
      const requests: [string, { method?: string; body?: unknown }][] = [
        ["/agents/revisor-7/messages", { body: { text: "oi" } }],
        ["/agents/revisor-7", {}],
        ["/agents/revisor-7/definition", {}],
        ["/agents/revisor-7", { method: "PATCH", body: { title: "x" } }],
        ["/agents/revisor-7/notes", {}],
      ];
      for (const [path, init] of requests) {
        const response = await t.api(path, init);
        assert.equal(response.status, 404, `${init.method ?? (init.body ? "POST" : "GET")} ${path}`);
      }
      assert.equal(fakeCalls().length, calls, "nenhum turno rodou");
      assert.equal(readFileSync(file, "utf8"), source, "a edição não gravou nada");
    } finally {
      rmSync(join(HOME, "agents", "revisor-7"), { recursive: true });
    }
  });

  it("o nome que o revisor recebe nunca é nome de agente", () => {
    for (const review of [1, 3, 10, 999]) {
      const slug = reviewerSlug(review);
      assert.equal(isAgentSlug(slug), false, slug);
      assert.equal(Number(REVIEWER_NAME.exec(slug)?.[1]), review, slug);
    }
  });
});

describe("o esforço padrão dos agentes (config)", () => {
  type Settings = { defaultEffort?: string; error?: string };
  const config = () => JSON.parse(readFileSync(join(HOME, "config.json"), "utf8")) as Record<string, unknown>;
  const effortOf = (agent: string) => argOf(lastCall(agent), "--effort");

  it("o agente sem esforço no AGENT.md roda com o padrão da config; o que tem segue com o dele; sem padrão, sem --effort", async () => {
    await makeAgent("pensa", { name: "Pensa" });
    await makeAgent("decide", { name: "Decide" });
    assert.equal((await t.api("/agents/decide", { method: "PATCH", body: { effort: "low" } })).status, 200);
    try {
      // Como hoje: sem padrão, o turno roda sem --effort (o padrão do Claude Code).
      await t.neoterm.chat("pensa", "oi");
      assert.equal(lastCall("Pensa").args.includes("--effort"), false);
      const saved = await t.api<Settings>("/settings", { method: "PATCH", body: { defaultEffort: "high" } });
      assert.equal(saved.status, 200);
      assert.equal(saved.body.defaultEffort, "high");
      assert.equal(config().defaultEffort, "high");
      // A partir do próximo turno.
      await t.neoterm.chat("pensa", "de novo");
      assert.equal(effortOf("Pensa"), "high");
      await t.neoterm.chat("decide", "oi");
      assert.equal(effortOf("Decide"), "low", "o do AGENT.md vence o padrão");
      // Num grupo também: o turno do agente é o mesmo.
      const folder = makeFolder("grupo-esforco");
      assert.equal((await t.api("/groups", { body: { slug: "pensam", folder, members: ["pensa", "decide"], coordinator: "pensa", objective: "Pensar" } })).status, 201);
      const calls = fakeCalls().length;
      assert.equal((await t.api("/groups/pensam/messages", { body: { text: "@decide e @pensa, opinem" } })).status, 202);
      await waitFor(() => {
        const group = fakeCalls().slice(calls);
        return group.some((call) => call.agent === "Pensa") && group.some((call) => call.agent === "Decide");
      }, 20_000);
      await waitFor(async () => !(await t.neoterm.state()).groups.find((group) => group.slug === "pensam")?.busy, 20_000);
      const inGroup = fakeCalls().slice(calls);
      assert.equal(argOf(inGroup.find((call) => call.agent === "Pensa")!, "--effort"), "high");
      assert.equal(argOf(inGroup.find((call) => call.agent === "Decide")!, "--effort"), "low");
      // De volta ao padrão do Claude Code: o campo sai da config, e o turno roda sem --effort.
      const cleared = await t.api<Settings>("/settings", { method: "PATCH", body: { defaultEffort: null } });
      assert.equal(cleared.status, 200);
      assert.equal(cleared.body.defaultEffort, undefined);
      assert.equal("defaultEffort" in config(), false);
      await t.neoterm.chat("pensa", "e agora");
      assert.equal(lastCall("Pensa").args.includes("--effort"), false);
    } finally {
      await t.api("/settings", { method: "PATCH", body: { defaultEffort: null } });
    }
  });

  it("a config aceita só os níveis do Claude Code; outro valor é recusado sem mudar nada", async () => {
    try {
      for (const level of ["low", "medium", "high", "xhigh", "max"]) {
        const saved = await t.api<Settings>("/settings", { method: "PATCH", body: { defaultEffort: level } });
        assert.equal(saved.status, 200, level);
        assert.equal(saved.body.defaultEffort, level);
      }
      for (const wrong of ["enorme", "", "HIGH", 3]) {
        const refused = await t.api<Settings>("/settings", { method: "PATCH", body: { defaultEffort: wrong } });
        assert.equal(refused.status, 400, String(wrong));
        assert.equal(refused.body.error, "defaultEffort: use um destes: low, medium, high, xhigh, max");
      }
      assert.equal((await t.api<Settings>("/settings")).body.defaultEffort, "max", "não mudou");
      assert.equal(config().defaultEffort, "max");
    } finally {
      await t.api("/settings", { method: "PATCH", body: { defaultEffort: null } });
    }
  });
});

describe("o Linear nos agentes", () => {
  /** O que o turno deixa entrar e o que tira: a lista de servidores permitidos e as ferramentas bloqueadas. */
  const connectorsOf = (call: ReturnType<typeof lastCall>) => ({
    strict: call.args.includes("--strict-mcp-config"),
    allowed: (JSON.parse(argOf(call, "--settings") ?? "{}") as { allowedMcpServers?: { serverUrl: string }[] }).allowedMcpServers,
    denied: argOf(call, "--disallowedTools")?.split(","),
    neoterm: (JSON.parse(argOf(call, "--mcp-config") ?? "{}") as { mcpServers?: { neoterm?: { url: string } } }).mcpServers?.neoterm?.url,
  });
  const DENIED = [
    "mcp__claude_ai_*__delete_*",
    "mcp__claude_ai_*__merge_*",
    "mcp__claude_ai_*__update_diff",
    "mcp__claude_ai_*__submit_diff_review",
    "mcp__claude_ai_*__resolve_diff_thread",
    "mcp__claude_ai_*__save_diff_comment",
    "mcp__claude_ai_*__share_*",
    "mcp__claude_ai_*__unshare_*",
    "mcp__claude_ai_*__mark_notification",
  ];

  it("a conversa e o grupo rodam com o Linear e as ferramentas do neoterm, e mais nenhum servidor; sem apagar, mesclar ou compartilhar", async () => {
    await makeAgent("linear", { name: "Linear" });
    await makeAgent("linear2", { name: "Linear2" });
    await t.neoterm.chat("linear", "oi");
    const chat = connectorsOf(lastCall("Linear"));
    assert.equal(chat.strict, false, "os conectores da conta só entram sem --strict-mcp-config");
    assert.match(chat.neoterm ?? "", /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    assert.deepEqual(chat.allowed, [{ serverUrl: chat.neoterm }, { serverUrl: "https://mcp.linear.app/*" }]);
    assert.deepEqual(chat.denied, DENIED);
    // Num grupo, o turno é o mesmo.
    const folder = makeFolder("grupo-linear");
    assert.equal((await t.api("/groups", { body: { slug: "linear-grupo", folder, members: ["linear", "linear2"], coordinator: "linear", objective: "Issues" } })).status, 201);
    const calls = fakeCalls().length;
    assert.equal((await t.api("/groups/linear-grupo/messages", { body: { text: "@linear2, olha as issues" } })).status, 202);
    await waitFor(() => fakeCalls().slice(calls).some((call) => call.agent === "Linear2"), 20_000);
    await waitFor(async () => !(await t.neoterm.state()).groups.find((group) => group.slug === "linear-grupo")?.busy, 20_000);
    const groupCall = fakeCalls().slice(calls).find((call) => call.agent === "Linear2")!;
    const group = connectorsOf(groupCall);
    assert.equal(group.strict, false);
    // As --settings do grupo levam também o hook da compactação.
    assert.deepEqual(compactHookOutputs(groupCall.args), [`${COMPACT_INSTRUCTIONS}\n`]);
    assert.deepEqual(group.allowed, [{ serverUrl: group.neoterm }, { serverUrl: "https://mcp.linear.app/*" }]);
    assert.deepEqual(group.denied, DENIED);
  });

  it("o .mcp.json da pasta do agente fica fora, mesmo com o endereço do Linear: o Linear dele é só o da conta", async () => {
    const folder = makeFolder("linear-mcpjson");
    writeFileSync(join(folder, ".mcp.json"), JSON.stringify({ mcpServers: { "linear-proj": { type: "http", url: "https://mcp.linear.app/mcp" } } }));
    await makeAgent("linear-mcpjson", { name: "LinearMcp", folders: [folder] });
    await t.neoterm.chat("linear-mcpjson", "oi");
    const call = lastCall("LinearMcp");
    assert.equal(realpathSync(call.cwd), realpathSync(folder));
    const settings = JSON.parse(argOf(call, "--settings")!) as { allowedMcpServers: { serverUrl: string }[]; disabledMcpjsonServers?: string[] };
    assert.deepEqual(settings.disabledMcpjsonServers, ["linear-proj"]);
    assert.deepEqual(settings.allowedMcpServers, [{ serverUrl: connectorsOf(call).neoterm }, { serverUrl: "https://mcp.linear.app/*" }]);
    // Os outros agentes, sem .mcp.json, ficam com o --settings de sempre.
    assert.equal((JSON.parse(argOf(lastCall("Linear"), "--settings")!) as Record<string, unknown>).disabledMcpjsonServers, undefined);
  });

  it("um turno que cai mostra só o erro dele, sem o aviso do Claude Code sobre os conectores barrados", async () => {
    const outcome = await t.neoterm.chat("linear", "!falhar o claude caiu");
    assert.equal(outcome.ok, false);
    assert.equal(outcome.error, "o claude caiu");
    const { body } = await t.api<{ runs: { status: string; error: string }[] }>("/agents/linear/runs?limit=1");
    assert.equal(body.runs[0]?.error, "o claude caiu");
  });
});

await waitFor(() => true);
