import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToString } from "ink";
import { isValidElement, type ReactNode } from "react";
import { ACCOUNT_ROW, CONFIG_ROWS, CUSTOM_ROW, type ConfigView, configRowLine, EFFORT_ROW, MODEL_ROW, renderConfig } from "../src/tui/config.ts";
import { theme } from "../src/tui/theme.ts";

/*
 * A tela de config desenhada (renderToString), larga o bastante para nada ser cortado: as seções, a
 * linha do esforço padrão e a linha de cada opção, que a tela usa para rolar até a escolhida.
 */

const base: ConfigView = {
  index: 0,
  saved: "#7CC4E8",
  typing: null,
  model: "claude-opus-5-5",
  effort: "",
  accounts: { names: ["principal", "conta2"], active: "principal" },
  adding: null,
  focused: false,
  error: null,
};
const lines = (view: ConfigView) => renderToString(renderConfig(view), { columns: 160 }).split("\n");

/** O texto das opções em destaque (o fundo na cor de destaque) na linha `at` da tela. */
function highlighted(node: ReactNode, at: number): string[] {
  const found: string[] = [];
  const walk = (current: ReactNode, inRow: boolean) => {
    if (Array.isArray(current)) return current.forEach((child) => walk(child, inRow));
    if (!isValidElement(current)) return;
    const props = current.props as { backgroundColor?: string; children?: ReactNode };
    const row = inRow || current.key === `r${at}`;
    if (row && props.backgroundColor === theme.accent && typeof props.children === "string") found.push(props.children.trim());
    walk(props.children, row);
  };
  walk(node, false);
  return found;
}

describe("a tela de config: o esforço padrão dos agentes", () => {
  it("a seção fica logo abaixo do modelo, com as opções e a dica", () => {
    const screen = lines(base);
    const model = screen.findIndex((line) => line.includes("MODELO PADRÃO DOS AGENTES"));
    const effort = screen.findIndex((line) => line.includes("ESFORÇO PADRÃO DOS AGENTES"));
    const account = screen.findIndex((line) => line.includes("CONTA DO CLAUDE"));
    assert.ok(model >= 0 && effort > model && account > effort, screen.join("\n"));
    assert.equal(effort, model + 3, "título, linha do modelo, linha em branco");
    assert.match(screen[effort + 1]!, /^\s+padrão\s+baixo\s+médio\s+alto\s+muito alto\s+máximo\s+←→ troca · vale para agentes sem esforço no AGENT\.md$/);
  });

  it("o escolhido fica em destaque; sem escolha, o padrão (o do Claude Code)", () => {
    assert.deepEqual(highlighted(renderConfig(base), EFFORT_ROW), ["padrão"]);
    assert.deepEqual(highlighted(renderConfig({ ...base, effort: "low" }), EFFORT_ROW), ["baixo"]);
    assert.deepEqual(highlighted(renderConfig({ ...base, effort: "xhigh" }), EFFORT_ROW), ["muito alto"]);
    assert.deepEqual(highlighted(renderConfig({ ...base, effort: "max" }), EFFORT_ROW), ["máximo"]);
    // O modelo continua com o dele.
    assert.deepEqual(highlighted(renderConfig({ ...base, effort: "max" }), MODEL_ROW), ["opus"]);
  });

  it("a linha de cada opção, para a tela rolar até a escolhida, com e sem erro; a conta é a última", () => {
    assert.equal(CONFIG_ROWS, ACCOUNT_ROW + 1);
    assert.deepEqual([MODEL_ROW, EFFORT_ROW, ACCOUNT_ROW], [CUSTOM_ROW + 1, CUSTOM_ROW + 2, CUSTOM_ROW + 3]);
    for (const error of [null, "um erro"]) {
      const screen = lines({ ...base, error });
      const at = (row: number) => screen[configRowLine(row, error !== null)] ?? "";
      assert.match(at(CUSTOM_ROW), /personalizada/, `com erro: ${error}`);
      assert.match(at(MODEL_ROW), /opus\s+sonnet\s+haiku/, `com erro: ${error}`);
      assert.match(at(EFFORT_ROW), /padrão\s+baixo/, `com erro: ${error}`);
      assert.match(at(ACCOUNT_ROW), /principal\s+conta2/, `com erro: ${error}`);
    }
  });
});
