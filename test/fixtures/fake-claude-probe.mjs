#!/usr/bin/env node
// Um `claude -p --output-format json` de mentira para a sonda da compactação (src/cli/probe-compaction.ts).
// Grava a sessão como o Claude Code grava: na pasta do projeto em <NEOTERM_CLAUDE_HOME>/projects, com o
// caminho da pasta de trabalho no nome e uma memory/ vazia dentro. "/compact" grava a fronteira e um
// resumo com tudo o que a sonda confere. Com FAKE_PROBE_FAIL_AT=n, o turno n (1, 2…) sai sem JSON; com
// FAKE_PROBE_PROJECT, a pasta do projeto tem esse nome, como se o Claude Code mudasse o jeito de nomear.
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const resume = args.indexOf("--resume");
const session = resume >= 0 ? args[resume + 1] : randomUUID();
const prompt = args.at(-1);
const folder = join(process.env.NEOTERM_CLAUDE_HOME, "projects", process.env.FAKE_PROBE_PROJECT ?? process.cwd().replace(/[^a-zA-Z0-9]/g, "-"));
mkdirSync(join(folder, "memory"), { recursive: true });
const file = join(folder, `${session}.jsonl`);
const line = (entry) => appendFileSync(file, `${JSON.stringify(entry)}\n`);

line({ type: "user", message: { role: "user", content: prompt } });
const turn = readFileSync(file, "utf8").split("\n").filter((entry) => entry.startsWith('{"type":"user","message"')).length;
if (turn === Number(process.env.FAKE_PROBE_FAIL_AT)) {
  process.stderr.write("erro de mentira no turno\n");
  process.exit(1);
}
if (prompt === "/compact") {
  line({ type: "system", subtype: "compact_boundary", timestamp: new Date().toISOString(), compactMetadata: { trigger: "manual", preTokens: 1_000 } });
  const summary = [
    "7. Pending Tasks:",
    "Estado para continuar",
    "- Decisões: o teto do bloco é 60 mil caracteres, porque o Codex usa 20 mil tokens; o limite por mensagem é 4 mil.",
    "- Perguntas: quem avisa o cliente.",
    "- Compromissos: rodar os testes amanhã às 9h e avisar.",
    "- Estado da tarefa: expectativa 113, commit fad58de na branch compactacao-1-mensagens; o deploy é às 22h.",
    "- Arquivos: src/agents/person-thread.ts, src/runner/turn.ts e docs/04-agentes.md.",
  ].join("\n");
  line({ type: "user", isCompactSummary: true, message: { role: "user", content: summary } });
}
process.stdout.write(`${JSON.stringify({ type: "result", subtype: "success", session_id: session, result: "ok" })}\n`);
