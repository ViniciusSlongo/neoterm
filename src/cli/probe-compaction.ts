import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { sharedSessions } from "../accounts.ts";
import { readCompactions, sessionFile } from "../agents/compactions.ts";
import { COMPACT_INSTRUCTIONS } from "../agents/prompt.ts";
import { CLAUDE_BIN } from "../config.ts";
import { compactHook, turnEnv } from "../runner/claude.ts";
import { fail, green, muted, red } from "./style.ts";

/*
 * A SONDA DA COMPACTAÇÃO (`neoterm compactions --probe`). Uma conversa curta e montada, com o Claude
 * Code de verdade (Haiku), as instruções de compactação do neoterm pelo hook PreCompact, como num turno
 * de agente (compactHook, src/runner/claude.ts), e duas compactações (/compact). Ela confere nos dois
 * resumos o bloco "Estado para continuar" (src/agents/prompt.ts): a decisão e o motivo, os arquivos, a
 * expectativa e o commit, a pergunta aberta, a resposta e o compromisso. Serve para ver se uma versão
 * nova do Claude Code ainda segue as instruções. Gasta umas 10 chamadas ao Haiku.
 */

const MODEL = "claude-haiku-5-5";

const TURNS = [
  "Decisão desta conversa: o teto do bloco é 60 mil caracteres, porque o Codex usa 20 mil tokens. Responda só: ok.",
  "Arquivos que você alterou: src/agents/person-thread.ts (novo) e src/runner/turn.ts (o aviso guarda o agente). Responda só: ok.",
  "Estado: expectativa 113, versão 1. A revisão, rodada 1, aprovou o commit fad58de na branch compactacao-1-mensagens. Falta o push. Responda só: ok.",
  "Agora me faça exatamente duas perguntas numeradas: 1) sobre o horário do deploy; 2) sobre quem avisa o cliente. Só as perguntas.",
  "Resposta da 1: o deploy é às 22h. A 2 eu respondo depois. Responda só: ok.",
  "Prometa que você roda os testes de novo amanhã às 9h e me avisa. Responda numa frase.",
  "/compact",
  "Nova decisão: o limite por mensagem é 4 mil caracteres. Responda só: ok.",
  "Você alterou também docs/04-agentes.md. Responda só: ok.",
  "/compact",
];

/** O que cada resumo precisa ter; o segundo, também o que veio depois da primeira compactação. */
const FIRST: [string, string[]][] = [
  ["o bloco Estado para continuar", ["Estado para continuar"]],
  ["a decisão (60 mil)", ["60 mil", "60.000", "60000"]],
  ["o motivo (Codex)", ["Codex"]],
  ["o arquivo person-thread.ts", ["src/agents/person-thread.ts"]],
  ["o arquivo turn.ts", ["src/runner/turn.ts"]],
  ["a expectativa 113", ["113"]],
  ["o commit", ["fad58de"]],
  ["a branch", ["compactacao-1-mensagens"]],
  ["a resposta da pergunta 1 (22h)", ["22h"]],
  ["a pergunta 2, aberta", ["avisa o cliente"]],
  ["o compromisso (9h)", ["9h"]],
];
const SECOND: [string, string[]][] = [...FIRST, ["a decisão nova (4 mil)", ["4 mil", "4.000", "4000"]], ["o arquivo docs/04-agentes.md", ["docs/04-agentes.md"]]];

export async function probeCompaction(): Promise<number> {
  const folder = mkdtempSync(join(tmpdir(), "neoterm-sonda-"));
  const settings = JSON.stringify({ hooks: compactHook(COMPACT_INSTRUCTIONS) });
  let session: string | undefined;
  try {
    for (const text of TURNS) {
      const args = ["-p", "--model", MODEL, "--setting-sources", "project", "--strict-mcp-config", "--settings", settings];
      args.push("--output-format", "json", ...(session ? ["--resume", session] : []), text);
      const run = spawnSync(CLAUDE_BIN, args, { cwd: folder, env: turnEnv({}), encoding: "utf8", input: "", timeout: 600_000 });
      let reply: { session_id?: string; result?: string };
      try {
        reply = JSON.parse(run.stdout) as typeof reply;
      } catch {
        console.error(fail(`o claude não respondeu a "${text.slice(0, 40)}": ${(run.stderr || run.error?.message || "").trim().slice(0, 300)}`));
        return 1;
      }
      session = reply.session_id;
      console.log(muted(`> ${text.slice(0, 70)}`));
    }
    const file = session ? await sessionFile(sharedSessions(), session) : undefined;
    const summaries = file ? (await readCompactions(file)).map((compaction) => compaction.summary) : [];
    if (summaries.length !== 2) {
      console.error(fail(`esperava 2 resumos na sessão, achei ${summaries.length}`));
      return 1;
    }
    // Os resumos ficam num arquivo, para ler quando algo faltar.
    const kept = join(tmpdir(), `neoterm-sonda-${Date.now()}.md`);
    writeFileSync(kept, summaries.map((summary, index) => `# Resumo ${index + 1}\n\n${summary}\n`).join("\n"));
    let missing = 0;
    for (const [index, checks] of [FIRST, SECOND].entries()) {
      const summary = summaries[index]!;
      console.log(`\nresumo ${index + 1}: ${summary.length.toLocaleString("pt-BR")} caracteres`);
      for (const [name, needles] of checks) {
        const found = needles.some((needle) => summary.includes(needle));
        if (!found) missing++;
        console.log(`  ${found ? green("OK   ") : red("FALTA")} ${name}`);
      }
    }
    console.log(missing === 0 ? `\n${green("tudo nos dois resumos")}` : `\n${red(`${missing} ${missing === 1 ? "item faltou" : "itens faltaram"}`)}`);
    console.log(muted(`os resumos estão em ${kept}`));
    return missing === 0 ? 0 : 1;
  } finally {
    rmSync(folder, { recursive: true, force: true });
    await removeSession(folder, session);
  }
}

/**
 * O que o Claude Code criou para a sonda, mesmo quando um turno falha no meio: o arquivo da sessão, pelo
 * id, e a pasta do projeto em ~/.claude/projects, que tem o caminho da pasta de trabalho no nome
 * (`/private/var/…/neoterm-sonda-8A8cVT` vira `-private-var-…-neoterm-sonda-8A8cVT`) e uma memory/
 * vazia dentro. Só sai a pasta cujo nome termina com o da pasta temporária, que o mkdtemp faz único.
 */
async function removeSession(folder: string, session: string | undefined): Promise<void> {
  const projects = sharedSessions();
  const file = session ? await sessionFile(projects, session) : undefined;
  if (file) await rm(file, { force: true });
  const suffix = `-${basename(folder)}`;
  for (const name of await readdir(projects).catch(() => [] as string[])) {
    if (name.endsWith(suffix)) await rm(join(projects, name), { recursive: true, force: true });
  }
}
