import { Box, Text, Transform } from "ink";
import { createElement as h, type ReactNode } from "react";
import type { LoginView } from "../account-login.ts";
import { EFFORT_OPTIONS } from "./forms.ts";
import { dropWrapSpace } from "./markdown.ts";
import { ACCENTS, theme } from "./theme.ts";

/*
 * A tela de configuração: a cor de destaque da interface (com prévia ao passar por cada uma), o
 * modelo e o esforço padrão dos agentes e a conta do Claude em uso. Uma linha por opção: as cores
 * prontas, uma personalizada, o modelo, o esforço e a conta.
 */

export const MODEL_OPTIONS = [
  { value: "claude-opus-5-5", label: "opus" },
  { value: "claude-sonnet-5-5", label: "sonnet" },
  { value: "claude-haiku-5-5", label: "haiku" },
];

/** As linhas da tela, na ordem: cada cor pronta, a personalizada, o modelo, o esforço e a conta. */
export const CONFIG_ROWS = ACCENTS.length + 4;
export const CUSTOM_ROW = ACCENTS.length;
export const MODEL_ROW = ACCENTS.length + 1;
export const EFFORT_ROW = ACCENTS.length + 2;
export const ACCOUNT_ROW = ACCENTS.length + 3;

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
  if (index === EFFORT_ROW) return model + 3;
  return model + 6;
}

/** As linhas de quem está entrando com uma conta: o nome, o login esperando, ou como ele terminou. */
function addingLines(adding: NonNullable<ConfigView["adding"]>): ReactNode[] {
  // Quando o ink quebra uma linha longa bem num espaço, a seguinte começa com ele: sem ele, alinhada.
  const line = (key: string, color: string | undefined, ...children: ReactNode[]) =>
    h(Box, { key, paddingLeft: 3 }, h(Transform, { transform: dropWrapSpace }, h(Text, { wrap: "wrap", ...(color ? { color } : {}) }, ...children)));
  if (adding.naming !== null) {
    return [line("nome", undefined, h(Text, { color: theme.muted }, "nome da conta nova: "), adding.naming, h(Text, { inverse: true }, " "), h(Text, { color: theme.muted }, "   enter abre o login · esc desiste"))];
  }
  const login = adding.login;
  if (!login) return [];
  const name = login.name;
  switch (login.state) {
    case "waiting":
      return [
        line("abri", undefined, `Abri o login do Claude no navegador para a ${name}.`),
        line("outra", theme.amber, "Entre com a OUTRA conta. Se o navegador já estiver na principal, troque de conta nele ou use uma janela anônima."),
        ...(login.url ? [line("link", theme.muted, "Se o navegador não abriu, abra este link: ", login.url)] : []),
        adding.code !== null
          ? line("codigo", undefined, h(Text, { color: theme.muted }, "código: "), adding.code, h(Text, { inverse: true }, " "), h(Text, { color: theme.muted }, "   enter manda · esc volta"))
          : line("teclas", theme.muted, "v cola um código, se a página mostrar um · esc cancela o login"),
      ];
    case "connected":
      return [line("fim", theme.green, `✓ ${name} conectada${login.plan ? ` · plano ${login.plan}` : ""}`)];
    case "duplicate":
      return [line("fim", theme.red, `✗ Essa é a mesma conta que a ${login.duplicateOf}: desfiz o login da ${name}. Entre com outra conta e aperte n de novo.`)];
    case "failed":
      return [line("fim", theme.red, `✗ O login da ${name} não terminou. Aperte n para tentar de novo.`)];
    case "expired":
      return [line("fim", theme.red, `✗ O login da ${name} passou de 10 min e foi cancelado. Aperte n para tentar de novo.`)];
    case "cancelled":
      return [line("fim", theme.muted, `login da ${name} cancelado`)];
  }
}

export type ConfigView = {
  index: number;
  /** A cor salva. */
  saved: string;
  /** Digitando uma cor personalizada: o que já foi digitado. */
  typing: string | null;
  model: string;
  /** O esforço padrão dos agentes; "" é o do Claude Code. */
  effort: string;
  /** As contas do Claude e a em uso; null enquanto carrega. */
  accounts: { names: string[]; active: string } | null;
  /**
   * Entrando com uma conta pela tela: o nome sendo digitado, o login (como o motor o conta) e o código
   * sendo digitado. null fora disso.
   */
  adding: { naming: string | null; login: LoginView | null; code: string | null } | null;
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

  lines.push(h(Box, { key: "t-esforco", marginTop: 1 }, h(Text, { color: theme.muted, bold: true }, "ESFORÇO PADRÃO DOS AGENTES")));
  lines.push(
    row(
      EFFORT_ROW,
      " ",
      ...EFFORT_OPTIONS.flatMap((option, position) => [
        position > 0 ? "  " : "",
        option.value === view.effort
          ? h(Text, { key: option.value || "padrao", backgroundColor: theme.accent, color: theme.onAccent, bold: true }, ` ${option.label} `)
          : h(Text, { key: option.value || "padrao", color: theme.muted }, ` ${option.label} `),
      ]),
      h(Text, { color: theme.muted }, "   ←→ troca · vale para agentes sem esforço no AGENT.md"),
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
      h(Text, { color: theme.muted }, accounts && accounts.names.length > 1 ? "   ←→ troca · n adiciona outra" : "   n adiciona outra conta"),
    ),
  );
  if (view.adding) lines.push(...addingLines(view.adding));

  // Prévia: as peças da interface que usam o destaque. Entrando com uma conta, ela sai: o login fica no
  // fim da tela, que rola até ele.
  if (view.adding) return h(Box, { flexDirection: "column", flexShrink: 0, paddingTop: 1 }, ...lines.map((line, at) => h(Box, { key: at, flexShrink: 0 }, line)));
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
