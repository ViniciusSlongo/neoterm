#!/usr/bin/env node
// Um `claude -p --output-format stream-json` de mentira, para testar o neoterm sem gastar o plano.
//
// O que ele faz vem de diretivas no prompt (ou nas respostas roteirizadas por agente em
// FAKE_CLAUDE_SCRIPT, um JSON { "Nome do agente": ["resposta 1", ...] | "sempre esta" }):
//   !ferramenta <Nome> <detalhe>   usa uma ferramenta, que dá certo
//   !negado <Nome> <detalhe>       usa uma ferramenta, que é negada
//   !mcp <ferramenta> <json>       chama uma ferramenta do neoterm pelo MCP de verdade
//   !sessao                        responde quantos prompts esta sessão já recebeu
//   !falhar <mensagem>             morre no meio, sem resultado
//   !erro <mensagem>               termina com resultado de erro
//   !dormir <ms>                   espera
//   !subagente <descrição> | <ações> | <ms por ação> [| fundo]
//                                  lança um subagente (Agent); "fundo" em segundo plano, e aí o agente
//                                  responde de novo quando os subagentes terminam
//   !retomar <descrição> | <ações> | <ms por ação>
//                                  retoma com SendMessage um subagente lançado em outro processo; os
//                                  eventos dele vêm com o id do SendMessage, e o agente responde de novo
//                                  quando ele termina
//   !vazio                         uma resposta vazia (como a de um aviso interno do Claude Code)
//   !aviso-antigo                  antes de ler a mensagem, o aviso de um subagente que morreu com o
//                                  processo anterior, tratado num turno interno de resultado vazio
//   !aviso-depois                  depois da resposta, um aviso na fila, tratado num turno interno vazio
//   !fundo-bash                    deixa um comando em segundo plano (um servidor) que não termina
//   !sem-eco                       não ecoa a mensagem que abre o turno (como num comando de barra)
//   !cair                          sai logo depois de responder, com os subagentes ainda rodando
//   !plano <uso> <minutos>         o uso da janela de 5 horas (0 a 1) e daqui a quantos minutos ela renova (negativo: já renovou)
//   !compactar                     a sessão é compactada no meio (compact_boundary)
//   !contexto <tokens>             o contexto informado no fim (sem isto, cresce 2 mil por mensagem)
//   !servico <ms>                  deixa um processo rodando em segundo plano (órfão) por <ms>, com o
//                                  ambiente do turno; o pid vai na resposta e em services.jsonl
//   !sh <comando>                  roda o comando no shell, na pasta e com o ambiente do processo
//                                  (como a ferramenta Bash), e responde "[sh <código>] <saída>"
// O resto do texto é a resposta. Sem nada, responde "eco: <última linha do prompt>".
// Cada chamada é registrada em $FAKE_CLAUDE_STATE/calls.jsonl. Se a entrada fecha com ele ainda
// trabalhando, isso vai para closed-early.jsonl: no Claude Code de verdade, o neoterm mataria o
// processo 15 s depois, no meio do trabalho.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const option = (name) => {
  const index = argv.indexOf(name);
  return index === -1 ? undefined : argv[index + 1];
};
// `claude auth status|login`: o login fica num arquivo em FAKE_CLAUDE_STATE (FAKE_LOGGED_OUT=1 começa sem).
if (argv[0] === "auth") {
  const { existsSync: exists, mkdirSync: mkdir, rmSync: remove, writeFileSync: write } = await import("node:fs");
  const { join: joinPath } = await import("node:path");
  // Numa conta do neoterm (CLAUDE_CONFIG_DIR), o login fica na pasta dela e começa sem; na de sempre,
  // começa com login, salvo FAKE_LOGGED_OUT=1.
  const account = process.env.CLAUDE_CONFIG_DIR;
  const dir = account ?? process.env.FAKE_CLAUDE_STATE ?? ".fake-claude";
  const flag = joinPath(dir, "logged-in");
  const loggedIn = exists(flag) || (!account && process.env.FAKE_LOGGED_OUT !== "1");
  // Cada comando de login fica registrado, com a pasta da conta: os testes conferem o logout.
  if (process.env.FAKE_CLAUDE_STATE) {
    const { appendFileSync: append } = await import("node:fs");
    mkdir(process.env.FAKE_CLAUDE_STATE, { recursive: true });
    append(joinPath(process.env.FAKE_CLAUDE_STATE, "auth.jsonl"), `${JSON.stringify({ command: argv[1], configDir: account ?? null })}\n`);
  }
  if (argv[1] === "logout") {
    remove(flag, { force: true });
    process.stdout.write("Successfully logged out.\n");
    process.exit(0);
  }
  // Quem é a conta (o e-mail e a organização): identity.json na pasta dela, ou um padrão pelo nome da
  // pasta (a principal é "principal@exemplo"). Todas na mesma organização, como as da pessoa.
  const { basename } = await import("node:path");
  const identityFile = joinPath(dir, "identity.json");
  const identity = () =>
    exists(identityFile) ? JSON.parse(readFileSync(identityFile, "utf8")) : { email: `${account ? basename(account) : "principal"}@exemplo`, orgId: "org-teste" };
  if (argv[1] === "status") {
    process.stdout.write(JSON.stringify(loggedIn ? { loggedIn: true, authMethod: "claude.ai", subscriptionType: "pro", ...identity() } : { loggedIn: false }));
    process.exit(loggedIn ? 0 : 1);
  }
  if (argv[1] === "login") {
    if (process.env.FAKE_LOGIN_FAILS === "1") {
      process.stdout.write("Login cancelado.\n");
      process.exit(1);
    }
    // Como o real sem terminal (conferido em 30/11/2026): avisa, mostra o link e espera. A volta do
    // navegador é o arquivo browser-returned na pasta da conta (com a identidade de quem entrou, se o
    // teste quiser outra); o código chega pela entrada ("codigo-certo" serve, o resto não).
    if (process.env.FAKE_LOGIN_WAITS === "1") {
      mkdir(dir, { recursive: true });
      write(joinPath(dir, "login.pid"), String(process.pid));
      process.stdout.write("Opening browser to sign in\u2026\n");
      process.stdout.write(`If the browser didn't open, visit:\nhttps://claude.example/oauth/authorize?z-${process.pid}\nPaste code here if prompted > `);
      const done = (ok) => {
        if (ok) write(flag, "1");
        process.stdout.write(ok ? "\nLogin successful.\n" : "\nInvalid code.\n");
        process.exit(ok ? 0 : 1);
      };
      const returned = joinPath(dir, "browser-returned");
      setInterval(() => {
        if (!exists(returned)) return;
        const who = readFileSync(returned, "utf8").trim();
        if (who) write(identityFile, who);
        remove(returned, { force: true });
        done(true);
      }, 50);
      const { createInterface: lines } = await import("node:readline");
      lines({ input: process.stdin }).on("line", (line) => done(line.trim() === "codigo-certo"));
      await new Promise(() => {});
    }
    mkdir(dir, { recursive: true });
    write(flag, "1");
    process.stdout.write("Login successful.\n");
    process.exit(0);
  }
}

// `claude mcp list`: as integrações como o Claude Code mostraria (FAKE_MCP_LIST, ou um exemplo).
if (argv[0] === "mcp" && argv[1] === "list") {
  process.stdout.write(
    process.env.FAKE_MCP_LIST ??
      [
        "Checking MCP server health…",
        "",
        "claude.ai Google Drive: https://drivemcp.googleapis.com/mcp/v1?token=segredo - ✔ Connected",
        "claude.ai Slack: https://mcp.slack.com/mcp - ! Needs authentication",
        "claude.ai Linear: https://mcp.linear.app/mcp - ✔ Connected",
        "github: npx -y @modelcontextprotocol/server-github - ✗ Failed to connect",
        "",
      ].join("\n"),
  );
  process.exit(0);
}

const state = process.env.FAKE_CLAUDE_STATE ?? join(process.cwd(), ".fake-claude");
mkdirSync(join(state, "sessions"), { recursive: true });

// Com uma lista de servidores permitidos (--settings com allowedMcpServers), o Claude Code de verdade
// avisa no stderr, logo no começo, os conectores da conta que ela barrou (conferido em 02/12/2026).
if (/"allowedMcpServers"/.test(option("--settings") ?? "")) {
  process.stderr.write("Warning: claude.ai MCP servers blocked by enterprise policy: claude.ai Gmail, claude.ai Google Drive, claude.ai Slack\n");
}

// A entrada: em stream-json (uma mensagem por linha, como o neoterm manda; mais podem chegar com o
// turno andando), ou texto puro.
const streaming = option("--input-format") === "stream-json";
const incoming = [];
let stdinClosed = false;
let wake = () => {};
/** Enquanto há trabalho a fazer: onde registrar que a entrada fechou cedo, e de quem. */
let working = null;
const reader = createInterface({ input: process.stdin });
reader.on("line", (line) => {
  incoming.push(line);
  wake();
});
reader.on("close", () => {
  stdinClosed = true;
  if (working) appendFileSync(working.file, `${JSON.stringify({ agent: working.agent, at: Date.now() })}\n`);
  wake();
});
async function nextLine() {
  while (incoming.length === 0 && !stdinClosed) await new Promise((resolve) => (wake = resolve));
  return incoming.shift() ?? null;
}
const textOf = (line) => {
  try {
    const message = JSON.parse(line);
    return typeof message?.message?.content === "string" ? message.message.content : "";
  } catch {
    return line;
  }
};
let prompt = "";
if (streaming) prompt = textOf((await nextLine()) ?? "");
else for (let line = await nextLine(); line !== null; line = await nextLine()) prompt += `${line}\n`;

const system = option("--append-system-prompt") ?? "";
const agent = /Você é ([^,.\n]+)/.exec(system)?.[1]?.trim() ?? "agente";
const resume = option("--resume");
const sessionId = resume ?? option("--session-id") ?? "sem-sessao";
const sessionFile = join(state, "sessions", `${sessionId}.json`);
// As variáveis do Claude Code que mudariam a compactação, se chegaram ao processo.
function compactEnv() {
  const names = ["CLAUDE_CODE_AUTO_COMPACT_WINDOW", "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE", "DISABLE_AUTO_COMPACT", "DISABLE_COMPACT"];
  return Object.fromEntries(names.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]));
}
const out = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

appendFileSync(
  join(state, "calls.jsonl"),
  `${JSON.stringify({ agent, cwd: process.cwd(), configDir: process.env.CLAUDE_CONFIG_DIR ?? null, compactEnv: compactEnv(), args: argv, prompt, system, at: Date.now() })}\n`,
);

if (resume && !existsSync(sessionFile)) {
  process.stderr.write(`No conversation found with session ID: ${resume}\n`);
  process.exit(1);
}
const history = existsSync(sessionFile) ? JSON.parse(readFileSync(sessionFile, "utf8")) : [];
history.push(prompt);
writeFileSync(sessionFile, JSON.stringify(history));

function scripted() {
  const file = process.env.FAKE_CLAUDE_SCRIPT;
  if (!file || !existsSync(file)) return undefined;
  const script = JSON.parse(readFileSync(file, "utf8"));
  const entry = script[agent];
  if (entry === undefined) return undefined;
  if (typeof entry === "string") return entry;
  const counterFile = join(state, `counter-${agent}.txt`);
  const used = existsSync(counterFile) ? Number(readFileSync(counterFile, "utf8")) : 0;
  // Escreve num temporário e renomeia: outro processo do mesmo agente que leia ao mesmo tempo (dois
  // revisores de uma vez) vê o número velho ou o novo, nunca o arquivo pela metade, que daria 0 e a
  // primeira resposta de novo. Dois processos ao mesmo tempo ainda podem pegar a mesma resposta.
  const temporary = `${counterFile}.${process.pid}.tmp`;
  writeFileSync(temporary, String(used + 1));
  renameSync(temporary, counterFile);
  return entry[used] ?? "(sem mais respostas no roteiro)";
}

const source = scripted() ?? prompt;
const tools = (option("--tools") ?? "").split(",").filter(Boolean);

out({ type: "system", subtype: "init", session_id: sessionId, model: option("--model") ?? "fake", tools, cwd: process.cwd() });
working = { file: join(state, "closed-early.jsonl"), agent };
// Um subagente de segundo plano morreu com o processo anterior: ao retomar, o Claude Code trata o
// aviso dele antes de ler a mensagem nova, num turno interno sem o modelo, de resultado vazio.
if (source.split("\n").some((line) => line.trim() === "!aviso-antigo")) {
  out({ type: "system", subtype: "task_notification", task_id: "task_antigo", status: "stopped", summary: "Background agent didn't finish before the previous session ended" });
  out({ type: "result", subtype: "success", is_error: false, result: "", num_turns: 0, origin: { kind: "task-notification" }, duration_ms: 1, session_id: sessionId });
  out({ type: "system", subtype: "init", session_id: sessionId, model: option("--model") ?? "fake", tools, cwd: process.cwd() });
}
// O eco da mensagem que abre o turno, como o claude faz com --replay-user-messages.
const has = (directive) => source.split("\n").some((line) => line.trim() === directive);
if (streaming && !has("!sem-eco")) out({ type: "user", isReplay: true, message: { role: "user", content: prompt }, session_id: sessionId });
// O uso do plano, com as janelas renovando no futuro (5 horas: daqui a 2 h; semana: daqui a 3 dias).
const planEvent = (fiveHour, fiveHourResetsIn) => {
  const now = Math.floor(Date.now() / 1000);
  out({
    type: "rate_limit_event",
    rate_limit_info: {
      unifiedWindows: { five_hour: { utilization: fiveHour, resetsAt: now + fiveHourResetsIn }, seven_day: { utilization: 0.2, resetsAt: now + 3 * 86400 } },
    },
  });
};
planEvent(0.1, 2 * 3600);

let toolCounter = 0;
const useTool = (name, detail, error) => {
  const id = `toolu_${++toolCounter}`;
  const input = ["Read", "Write", "Edit"].includes(name) ? { file_path: detail } : name === "Bash" ? { command: detail } : { query: detail };
  out({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] }, session_id: sessionId });
  out({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: id, content: error ?? "ok", ...(error ? { is_error: true } : {}) }] },
    session_id: sessionId,
  });
};

async function callMcp(tool, args) {
  const config = JSON.parse(option("--mcp-config") ?? "{}");
  const server = config.mcpServers?.neoterm;
  if (!server) return "[sem servidor mcp]";
  const post = async (body) => {
    const response = await fetch(server.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...server.headers },
      body: JSON.stringify(body),
    });
    return response.status === 202 ? undefined : response.json();
  };
  await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "0" } } });
  await post({ jsonrpc: "2.0", method: "notifications/initialized" });
  const result = await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tool, arguments: args } });
  const id = `toolu_mcp_${++toolCounter}`;
  out({ type: "assistant", message: { content: [{ type: "tool_use", id, name: `mcp__neoterm__${tool}`, input: args }] } });
  const text = result?.result?.content?.[0]?.text ?? JSON.stringify(result);
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: text, ...(result?.result?.isError ? { is_error: true } : {}) }] } });
  return text;
}

// As mensagens que chegaram com o turno andando: ele as "lê" depois de cada passo (o eco do
// --replay-user-messages) e as considera na resposta.
const considered = [];
const echo = (text) => out({ type: "user", isReplay: true, message: { role: "user", content: text }, session_id: sessionId });
function drain() {
  while (streaming && incoming.length > 0) {
    const text = textOf(incoming.shift());
    echo(text);
    considered.push(text);
    history.push(text);
  }
  writeFileSync(sessionFile, JSON.stringify(history));
}

const reply = [];
let contextTokens;
// Os subagentes em segundo plano, e os que já terminaram.
const backgroundWork = [];
const finishedSubagents = [];
let exitAfterAnswer = false;

/** Um subagente: as ações dele saem marcadas com a ferramenta Agent que o lançou. */
async function subagent(description, actions, delay, background) {
  const id = `toolu_agent_${++toolCounter}`;
  out({
    type: "assistant",
    message: { content: [{ type: "tool_use", id, name: "Agent", input: { description, prompt: description, subagent_type: "general-purpose", ...(background ? { run_in_background: true } : {}) } }] },
    session_id: sessionId,
  });
  const work = async () => {
    for (let step = 1; step <= actions; step++) {
      await sleep(delay);
      const toolId = `toolu_sub_${++toolCounter}`;
      out({ type: "assistant", parent_tool_use_id: id, message: { content: [{ type: "tool_use", id: toolId, name: "Bash", input: { command: `passo ${step} de ${description}` } }] }, session_id: sessionId });
      out({ type: "user", parent_tool_use_id: id, message: { content: [{ type: "tool_result", tool_use_id: toolId, content: "ok" }] }, session_id: sessionId });
      if (background) out({ type: "system", subtype: "task_progress", task_id: `task_${id}`, tool_use_id: id, description: `passo ${step}` });
    }
    out({ type: "assistant", parent_tool_use_id: id, message: { content: [{ type: "text", text: `relatório de ${description}` }] }, session_id: sessionId });
  };
  if (!background) {
    await work();
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: `relatório de ${description}` }] }, session_id: sessionId });
    return;
  }
  out({ type: "system", subtype: "task_started", task_id: `task_${id}`, tool_use_id: id, description, task_type: "local_agent" });
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "Async agent launched successfully." }] }, session_id: sessionId });
  backgroundWork.push(
    work().then(() => {
      out({ type: "system", subtype: "task_notification", task_id: `task_${id}`, tool_use_id: id, status: "completed", summary: `relatório de ${description}` });
      finishedSubagents.push(description);
    }),
  );
}
/** Um subagente de outro processo retomado com SendMessage: as ações dele vêm com o id do Agent antigo. */
function resumeSubagent(description, actions, delay) {
  const id = `toolu_send_${++toolCounter}`;
  const taskId = `task_antigo_${toolCounter}`;
  out({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "SendMessage", input: { to: taskId, message: description, summary: description } }] }, session_id: sessionId });
  out({ type: "system", subtype: "task_started", task_id: taskId, tool_use_id: id, description, task_type: "local_agent" });
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: `{"success":true,"message":"Resuming agent ${taskId}"}` }] }, session_id: sessionId });
  const work = async () => {
    for (let step = 1; step <= actions; step++) {
      await sleep(delay);
      const toolId = `toolu_sub_${++toolCounter}`;
      out({ type: "assistant", parent_tool_use_id: "toolu_agent_antigo", message: { content: [{ type: "tool_use", id: toolId, name: "Bash", input: { command: `passo ${step} de ${description}` } }] }, session_id: sessionId });
      out({ type: "user", parent_tool_use_id: "toolu_agent_antigo", message: { content: [{ type: "tool_result", tool_use_id: toolId, content: "ok" }] }, session_id: sessionId });
      out({ type: "system", subtype: "task_progress", task_id: taskId, tool_use_id: id, description: `passo ${step}` });
    }
    out({ type: "system", subtype: "task_notification", task_id: taskId, tool_use_id: id, status: "completed", summary: `relatório de ${description}` });
    finishedSubagents.push(description);
  };
  backgroundWork.push(work());
}
for (const line of source.split("\n")) {
  const directive = /^!(\S+)\s*(.*)$/.exec(line.trim());
  if (!directive) {
    if (scripted !== undefined && source !== prompt) reply.push(line);
    continue;
  }
  const [, name, rest] = directive;
  if (name === "ferramenta" || name === "negado") {
    const [tool, ...detail] = rest.split(" ");
    useTool(tool, detail.join(" "), name === "negado" ? "File is in a directory that is denied by your permission settings." : undefined);
  } else if (name === "mcp") {
    const space = rest.indexOf(" ");
    const tool = space === -1 ? rest : rest.slice(0, space);
    const args = space === -1 ? {} : JSON.parse(rest.slice(space + 1));
    reply.push(`[${tool}] ${await callMcp(tool, args)}`);
  } else if (name === "sessao") {
    reply.push(`sessão com ${history.length} mensagens`);
  } else if (name === "subagente") {
    const [description, actions = "2", delay = "50", mode = ""] = rest.split("|").map((piece) => piece.trim());
    await subagent(description, Number(actions), Number(delay), mode === "fundo");
  } else if (name === "retomar") {
    const [description, actions = "2", delay = "50"] = rest.split("|").map((piece) => piece.trim());
    resumeSubagent(description, Number(actions), Number(delay));
  } else if (name === "vazio") {
    out({ type: "result", subtype: "success", is_error: false, result: "", num_turns: 0, origin: { kind: "task-notification" }, duration_ms: 1, session_id: sessionId });
  } else if (name === "fundo-bash") {
    const id = `toolu_bash_${++toolCounter}`;
    out({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: { command: "npm run dev", run_in_background: true } }] }, session_id: sessionId });
    out({ type: "system", subtype: "task_started", task_id: `bash_${id}`, tool_use_id: id, description: "npm run dev", task_type: "local_bash" });
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: `Command running in background with ID: bash_${id}` }] }, session_id: sessionId });
  } else if (name === "cair") {
    exitAfterAnswer = true;
  } else if (name === "plano") {
    const [use, minutes] = rest.split(" ").map(Number);
    planEvent(use, Math.round(minutes * 60));
  } else if (name === "contexto") {
    contextTokens = Number(rest);
  } else if (name === "compactar") {
    out({ type: "system", subtype: "compact_boundary", session_id: sessionId });
  } else if (name === "servico") {
    const child = spawn(process.execPath, ["-e", `setTimeout(() => {}, ${Number(rest) || 60000})`], { detached: true, stdio: "ignore" });
    child.unref();
    appendFileSync(join(state, "services.jsonl"), `${JSON.stringify({ agent, pid: child.pid })}\n`);
    reply.push(`servico ${child.pid}`);
  } else if (name === "sh") {
    const result = spawnSync("/bin/sh", ["-c", rest], { encoding: "utf8" });
    reply.push(`[sh ${result.status}] ${`${result.stdout ?? ""}${result.stderr ?? ""}`.trim()}`);
  } else if (name === "dormir") {
    await sleep(Number(rest));
  } else if (name === "falhar") {
    process.stderr.write(`${rest}\n`);
    process.exit(1);
  } else if (name === "erro") {
    out({ type: "result", subtype: "error_during_execution", is_error: true, result: rest, duration_ms: 5 });
    process.exit(0);
  }
  drain();
}
drain();

let text = reply.join("\n").trim();
if (!text) {
  const lines = prompt.trim().split("\n").filter((line) => line.trim() && !line.trim().startsWith("!"));
  text = `eco: ${lines.at(-1) ?? ""}`;
}
if (considered.length > 0) text += `\nconsiderei: ${considered.join(" | ")}`;
out({ type: "assistant", message: { content: [{ type: "text", text }] }, session_id: sessionId });
out({
  type: "result",
  subtype: "success",
  is_error: false,
  result: text,
  num_turns: 1,
  ...(has("!aviso-depois") ? { queued_turn_count: 1 } : {}),
  duration_ms: 12,
  session_id: sessionId,
  usage: { input_tokens: 5, cache_read_input_tokens: contextTokens ?? history.length * 2000, cache_creation_input_tokens: 100, output_tokens: 50 },
  modelUsage: { "claude-haiku-5-5": { contextWindow: 200000 } },
});

if (exitAfterAnswer) process.exit(0);
// Um aviso que estava na fila: o Claude Code o trata num turno interno, sem o modelo.
if (has("!aviso-depois")) {
  out({ type: "system", subtype: "init", session_id: sessionId, model: option("--model") ?? "fake", tools, cwd: process.cwd() });
  out({ type: "result", subtype: "success", is_error: false, result: "", num_turns: 0, origin: { kind: "task-notification" }, duration_ms: 1, session_id: sessionId });
}
if (backgroundWork.length === 0) working = null;

// Com subagentes em segundo plano, o Claude Code espera eles terminarem e acorda o agente, que
// responde de novo.
if (backgroundWork.length > 0) {
  await Promise.all(backgroundWork);
  out({ type: "system", subtype: "init", session_id: sessionId, model: option("--model") ?? "fake", tools, cwd: process.cwd() });
  const followUp = `subagentes terminaram: ${finishedSubagents.join(", ")}`;
  out({ type: "assistant", message: { content: [{ type: "text", text: followUp }] }, session_id: sessionId });
  out({ type: "result", subtype: "success", is_error: false, result: followUp, num_turns: 1, origin: { kind: "task-notification" }, duration_ms: 7, session_id: sessionId });
  working = null;
}

// O que chega depois da resposta vira o turno seguinte, até a entrada fechar.
for (let line = streaming ? await nextLine() : null; line !== null; line = await nextLine()) {
  const extra = textOf(line);
  echo(extra);
  history.push(extra);
  writeFileSync(sessionFile, JSON.stringify(history));
  out({ type: "assistant", message: { content: [{ type: "text", text: `eco: ${extra}` }] }, session_id: sessionId });
  out({ type: "result", subtype: "success", is_error: false, result: `eco: ${extra}`, num_turns: 1, duration_ms: 5, session_id: sessionId });
}
