import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

/**
 * Os hooks PreCompact das --settings de um turno (os argumentos do claude), e o que cada um imprime
 * rodado num shell, como o Claude Code o roda antes de resumir a conversa.
 */
export function compactHookOutputs(args: readonly string[]): string[] {
  const index = args.indexOf("--settings");
  if (index === -1) return [];
  const settings = JSON.parse(args[index + 1]!) as { hooks?: { PreCompact?: { matcher?: string; hooks: { type: string; command: string }[] }[] } };
  return (settings.hooks?.PreCompact ?? []).flatMap((entry) => {
    assert.equal(entry.matcher, undefined, "sem matcher: vale para a compactação automática e para o /compact");
    return entry.hooks.map((hook) => {
      assert.equal(hook.type, "command");
      return execFileSync("sh", ["-c", hook.command], { encoding: "utf8" });
    });
  });
}
