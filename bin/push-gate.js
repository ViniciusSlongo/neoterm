#!/usr/bin/env node
// O hook pre-push da trava dos agentes (src/runner/push-gate.ts). O git o roda nos processos de
// agente, com o endereço do motor e depois os argumentos dele; as refs que sobem vêm na entrada.
import { checkPush } from "../src/runner/push-gate.ts";

let lines = "";
for await (const chunk of process.stdin) lines += chunk;
const result = await checkPush({ lines, motor: process.argv[2] ?? "", agent: process.env.NEOTERM_AGENT, cwd: process.cwd() });
if (!result.ok) {
  process.stderr.write(`${result.message}\n`);
  process.exitCode = 1;
}
