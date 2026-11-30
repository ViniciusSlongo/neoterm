import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";

/*
 * O Claude falso dos testes (test/fixtures/fake-claude.mjs). Vários processos do mesmo agente podem
 * rodar ao mesmo tempo (dois revisores de uma vez): o contador do roteiro aguenta isso.
 */

const FAKE = fileURLToPath(new URL("./fixtures/fake-claude.mjs", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "neoterm-falso-"));
after(() => rmSync(dir, { recursive: true, force: true }));

/** Um processo do Claude falso, como o motor o abre, para o agente "x"; devolve o texto da resposta. */
function fakeTurn(env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    const args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--append-system-prompt", "Você é x.", "--session-id", crypto.randomUUID()];
    const child = spawn(process.execPath, [FAKE, ...args], { env, stdio: ["pipe", "pipe", "inherit"] });
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (out += chunk));
    child.stdin.end(`${JSON.stringify({ type: "user", message: { role: "user", content: "oi" } })}\n`);
    child.once("error", reject);
    child.once("close", () => {
      const result = out
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { type: string; result?: string })
        .find((event) => event.type === "result");
      if (result?.result === undefined) reject(new Error(`o Claude falso não respondeu:\n${out}`));
      else resolve(result.result);
    });
  });
}

/**
 * Um leitor que lê o contador sem parar, até o arquivo de parada aparecer (ou 30 s), e conta quantas
 * vezes o achou vazio ou pela metade (o que não é um número).
 */
const READER = `
const { existsSync, readFileSync } = require("node:fs");
const [counter, stop] = process.argv.slice(1);
const limit = Date.now() + 30000;
let reads = 0;
let bad = 0;
while (!existsSync(stop) && Date.now() < limit) {
  for (let i = 0; i < 500; i++) {
    let text;
    try {
      text = readFileSync(counter, "utf8");
    } catch {
      continue;
    }
    reads++;
    if (!/^[1-9][0-9]*$/.test(text)) bad++;
  }
}
process.stdout.write(JSON.stringify({ reads, bad }));
`;

describe("o contador do roteiro do Claude falso", () => {
  it("com vários processos do mesmo agente ao mesmo tempo, nunca é lido pela metade, e a primeira resposta sai uma vez só", async () => {
    const state = join(dir, "state");
    const script = join(dir, "script.json");
    writeFileSync(script, JSON.stringify({ x: ["primeira", ...Array<string>(100).fill("outra")] }));
    const env = { ...process.env, FAKE_CLAUDE_STATE: state, FAKE_CLAUDE_SCRIPT: script };
    assert.equal(await fakeTurn(env), "primeira");

    const stop = join(dir, "parar");
    const reader = spawn(process.execPath, ["-e", READER, join(state, "counter-x.txt"), stop], { stdio: ["ignore", "pipe", "inherit"] });
    let report = "";
    reader.stdout.setEncoding("utf8").on("data", (chunk: string) => (report += chunk));
    const read = new Promise((resolve) => reader.once("close", resolve));
    const answers: string[] = [];
    try {
      // 10 processos de cada vez, por 5 rodadas.
      for (let round = 0; round < 5; round++) answers.push(...(await Promise.all(Array.from({ length: 10 }, () => fakeTurn(env)))));
    } finally {
      writeFileSync(stop, "");
      await read;
    }
    const { reads, bad } = JSON.parse(report) as { reads: number; bad: number };
    assert.ok(reads > 1000, `o leitor leu só ${reads} vezes`);
    assert.equal(bad, 0, `o leitor achou o contador vazio ou pela metade ${bad} vezes em ${reads}`);
    assert.equal(answers.length, 50);
    assert.equal(answers.filter((answer) => answer === "primeira").length, 0, "a primeira resposta saiu de novo");
  });
});
