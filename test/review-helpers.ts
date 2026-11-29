import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeFolder } from "./harness.ts";

/* O que os testes das revisões usam: os repositórios de teste e o veredito do revisor falso. */

export const git = (repo: string, ...args: string[]) =>
  execFileSync("git", ["-C", repo, "-c", "user.name=teste", "-c", "user.email=teste@neoterm", ...args], { encoding: "utf8" }).trim();

/** Um repositório de skills como o do time, com a hw:revisao. */
export function skillsRepo(): string {
  const repo = makeFolder("skills-revisao");
  git(repo, "init", "-q", "-b", "main");
  mkdirSync(join(repo, ".claude-plugin"), { recursive: true });
  writeFileSync(join(repo, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "hw", version: "0.1.0" }));
  mkdirSync(join(repo, "skills", "revisao"), { recursive: true });
  writeFileSync(join(repo, "skills", "revisao", "SKILL.md"), "---\nname: revisao\ndescription: revisa\n---\nrevise\n");
  writeFileSync(join(repo, "MODO.md"), "# Modo do time\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "skills");
  return repo;
}

/** O projeto: um repositório com a base e um commit por cima. */
export function projectRepo(name: string): { folder: string; base: string; commit: (message: string) => string } {
  const folder = makeFolder(name);
  git(folder, "init", "-q", "-b", "main");
  writeFileSync(join(folder, "app.ts"), "export const x = 1;\n");
  git(folder, "add", "-A");
  git(folder, "commit", "-q", "-m", "base");
  const base = git(folder, "rev-parse", "HEAD");
  let counter = 1;
  return {
    folder: realpathSync(folder),
    base,
    commit: (message: string) => {
      writeFileSync(join(folder, "app.ts"), `export const x = ${++counter};\n`);
      git(folder, "commit", "-q", "-am", message);
      return git(folder, "rev-parse", "HEAD");
    },
  };
}

export const EXPECTATION = `**Objetivo.** O x passa a valer 2.

**Resultados esperados.**
- E1. app.ts exporta x = 2.
- E2. pendente: o x pode ser 3?

**Como verificar.**
- E1. Ler o arquivo.

**Fora de escopo.** O resto do app.
`;

export type Verdict = Record<string, unknown>;
export const verdict = (commit: string, round: number, extra: Partial<Verdict> = {}): Verdict => ({
  status: "mudancas",
  commit,
  rodada: round,
  expectativa: [
    { id: "E1", resultado: "nao_atendido", evidencia: "x = 1" },
    { id: "E2", resultado: "pendente" },
  ],
  fora_de_escopo_ok: true,
  achados: [{ id: "A1", nivel: "bloqueia", angulo: "bugs", local: "app.ts:1", achado: "o x continua 1", evidencia: "cat app.ts" }],
  anteriores: [],
  ...extra,
});
export const answer = (value: Verdict, summary = "Revisei o commit.") => `${summary}\n\n\`\`\`json hw-veredito\n${JSON.stringify(value, null, 2)}\n\`\`\``;
export const call = (tool: string, args: Record<string, unknown>) => `!mcp ${tool} ${JSON.stringify(args)}`;
