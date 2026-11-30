import { Box, Text } from "ink";
import { createElement as h, type ReactNode } from "react";
import { ACCENTS, theme } from "./theme.ts";

/*
 * A tela de configuração: a cor de destaque da interface (com prévia ao passar por cada uma), o
 * modelo padrão dos agentes e a conta do Claude em uso. Uma linha por opção: as cores prontas, uma
 * personalizada, o modelo e a conta.
 */

export const MODEL_OPTIONS = [
  { value: "claude-opus-5-5", label: "opus" },
  { value: "claude-sonnet-5-5", label: "sonnet" },
  { value: "claude-haiku-5-5", label: "haiku" },
];

/** As linhas da tela, na ordem: cada cor pronta, a personalizada, o modelo e a conta. */
export const CONFIG_ROWS = ACCENTS.length + 3;
export const CUSTOM_ROW = ACCENTS.length;
export const MODEL_ROW = ACCENTS.length + 1;
export const ACCOUNT_ROW = ACCENTS.length + 2;

/**
 * A linha da tela em que fica cada opção (a primeira é a 0), para a tela rolar até a escolhida num
 * terminal baixo. Acompanha o desenho de renderConfig: o respiro do topo, o título das cores, as
 * cores, a personalizada, o erro (se há), e cada seção seguinte com uma linha em branco e o título.
 */
export function configRowLine(index: number, hasError: boolean): number {
  const custom = 2 + CUSTOM_ROW;
  if (index <= CUSTOM_ROW) return 2 + index;
  const model = custom + (hasError ? 1 : 0) + 3;
  if (index === MODEL_ROW) return model;
  return model + 3;
}

export type ConfigView = {
  index: number;
  /** A cor salva. */
  saved: string;
  /** Digitando uma cor personalizada: o que já foi digitado. */
  typing: string | null;
  model: string;
  /** As contas do Claude e a em uso; null enquanto carrega. */
  accounts: { names: string[]; active: string } | null;
  focused: boolean;
  error: string | null;
};

export function renderConfig(view: ConfigView): ReactNode {
  const lines: ReactNode[] = [];
  const row = (at: number, ...children: ReactNode[]) => {
    const active = at === view.index && view.focused;
    const bg = active ? { backgroundColor: theme.selected } : {};
    return h(Text, { key: `r${at}`, wrap: "truncate-end", ...bg }, h(Text, { ...bg }, active ? "▌" : " "), ...children);
  };

  lines.push(h(Text, { key: "t-cor", color: theme.muted, bold: true }, "COR DE DESTAQUE"));
  ACCENTS.forEach((accent, at) => {
    const current = accent.hex.toUpperCase() === view.saved.toUpperCase();
    lines.push(
      row(
        at,
        h(Text, { color: accent.hex }, " ███ "),
        h(Text, { bold: at === view.index }, accent.name.padEnd(10)),
        h(Text, { color: theme.muted }, accent.hex),
        current ? h(Text, { color: theme.green }, "  ✓ em uso") : null,
      ),
    );
  });
  const customSaved = !ACCENTS.some((accent) => accent.hex.toUpperCase() === view.saved.toUpperCase());
  lines.push(
    row(
      CUSTOM_ROW,
      view.typing !== null
        ? h(Text, null, h(Text, { color: theme.muted }, " cor: "), h(Text, null, view.typing), h(Text, { inverse: true }, " "), h(Text, { color: theme.muted }, "  #RRGGBB · enter aplica · esc desiste"))
        : h(
            Text,
            null,
            h(Text, { color: customSaved ? view.saved : theme.muted }, " ███ "),
            h(Text, { bold: view.index === CUSTOM_ROW }, "personalizada".padEnd(14)),
            customSaved ? h(Text, null, h(Text, { color: theme.muted }, view.saved), h(Text, { color: theme.green }, "  ✓ em uso")) : h(Text, { color: theme.muted }, "enter e digite #RRGGBB"),
          ),
    ),
  );

  // O erro logo abaixo de onde se digitou, à vista mesmo num terminal baixo.
  if (view.error) lines.push(h(Text, { key: "err", color: theme.red, wrap: "wrap" }, `  ✗ ${view.error}`));
  lines.push(h(Box, { key: "t-modelo", marginTop: 1 }, h(Text, { color: theme.muted, bold: true }, "MODELO PADRÃO DOS AGENTES")));
  lines.push(
    row(
      MODEL_ROW,
      " ",
      ...MODEL_OPTIONS.flatMap((option, position) => [
        position > 0 ? "  " : "",
        option.value === view.model
          ? h(Text, { key: option.value, backgroundColor: theme.accent, color: theme.onAccent, bold: true }, ` ${option.label} `)
          : h(Text, { key: option.value, color: theme.muted }, ` ${option.label} `),
      ]),
      h(Text, { color: theme.muted }, "   ←→ troca · vale para agentes sem modelo no AGENT.md"),
    ),
  );

  lines.push(h(Box, { key: "t-conta", marginTop: 1 }, h(Text, { color: theme.muted, bold: true }, "CONTA DO CLAUDE")));
  const accounts = view.accounts;
  lines.push(
    row(
      ACCOUNT_ROW,
      " ",
      ...(accounts
        ? accounts.names.flatMap((name, position) => [
            position > 0 ? "  " : "",
            name === accounts.active
              ? h(Text, { key: name, backgroundColor: theme.accent, color: theme.onAccent, bold: true }, ` ${name} `)
              : h(Text, { key: name, color: theme.muted }, ` ${name} `),
          ])
        : [h(Text, { key: "carregando", color: theme.muted }, "carregando…")]),
      h(
        Text,
        { color: theme.muted },
        accounts && accounts.names.length > 1 ? "   ←→ troca · os próximos turnos rodam nela" : "   para entrar com mais uma: neoterm account add <nome>",
      ),
    ),
  );

  // Prévia: as peças da interface que usam o destaque.
  lines.push(h(Box, { key: "t-previa", marginTop: 1 }, h(Text, { color: theme.muted, bold: true }, "PRÉVIA")));
  lines.push(
    h(
      Box,
      { key: "previa", flexDirection: "column", paddingLeft: 1 },
      h(Text, null, h(Text, { bold: true, color: theme.onAccent, backgroundColor: theme.accent }, " analista "), h(Text, { color: theme.muted }, " · Financeiro")),
      h(
        Box,
        { marginTop: 1, paddingX: 1, backgroundColor: theme.person, borderStyle: "bold", borderTop: false, borderRight: false, borderBottom: false, borderColor: theme.accent, width: 44 },
        h(Text, null, "quanto entrou essa semana? @dev"),
      ),
      h(Text, null, h(Text, { color: theme.green }, "● "), "O extrato está em ", h(Text, { color: theme.accent }, "docs/novembro.csv")),
      h(Text, null, h(Text, { color: theme.accent, bold: true }, "> "), h(Text, { color: theme.muted }, "mensagem para analista"), "   ", h(Text, { color: theme.accent }, "◆ painel")),
    ),
  );
  return h(Box, { flexDirection: "column", flexShrink: 0, paddingTop: 1 }, ...lines.map((line, at) => h(Box, { key: at, flexShrink: 0 }, line)));
}
