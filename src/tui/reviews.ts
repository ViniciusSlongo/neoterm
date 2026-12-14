import { homedir } from "node:os";
import { basename } from "node:path";
import { Box, Text, Transform } from "ink";
import { createElement as h, type ReactNode } from "react";
import type { ReviewCheckStatus } from "../db/schema.ts";
import type { ReviewCheckView, ReviewDetail, ReviewSummary, RoundState } from "../review/log.ts";
import { describeWhen } from "../routines/schedule.ts";
import { duration } from "./format.ts";
import { dropWrapSpace } from "./markdown.ts";
import { theme } from "./theme.ts";

/*
 * A tela de revisões (Parte 4): a lista de todas as revisões e o detalhe de uma. Só mostra; quem pede
 * e quem revisa são os agentes (request_review). A checagem do projeto antes do revisor
 * (src/review/checks.ts) aparece na lista quando é o último movimento da revisão, e no detalhe, na
 * seção CHECAGENS. Um motor de antes não manda as checagens: sem elas, a tela é a de antes.
 */

const STATES: Record<RoundState, { label: string; color: string }> = {
  queued: { label: "na fila", color: theme.muted },
  running: { label: "rodando", color: theme.accent },
  approved: { label: "aprovado", color: theme.green },
  changes: { label: "mudanças", color: theme.amber },
  failed: { label: "falhou", color: theme.red },
};

const CHECK_STATES: Record<ReviewCheckStatus, { label: string; color: string }> = {
  queued: { label: "na fila", color: theme.muted },
  running: { label: "rodando", color: theme.accent },
  passed: { label: "passou", color: theme.green },
  failed: { label: "recusada", color: theme.red },
  error: { label: "não rodou", color: theme.red },
};

/** O estado de uma checagem em palavras: "recusada (saída 3)", "recusada (passou do teto)", "rodando"… */
export function checkStateText(check: Pick<ReviewCheckView, "state" | "exitCode" | "timedOut">): string {
  const label = CHECK_STATES[check.state].label;
  if (check.state !== "failed") return label;
  return check.timedOut ? `${label} (passou do teto)` : `${label} (saída ${check.exitCode})`;
}

const RESULTS: Record<string, { glyph: string; color: string }> = {
  atendido: { glyph: "✓", color: theme.green },
  nao_atendido: { glyph: "✗", color: theme.red },
  nao_verificavel: { glyph: "?", color: theme.amber },
  pendente: { glyph: "·", color: theme.muted },
};

/** O estado de uma rodada em palavras: "mudanças (2 bloqueiam)", "aprovado"… */
export function stateText(state: RoundState, blockers: number | null): string {
  const label = STATES[state].label;
  return state === "changes" && blockers ? `${label} (${blockers} ${blockers === 1 ? "bloqueia" : "bloqueiam"})` : label;
}

const home = (folder: string) => folder.replace(homedir(), "~");

/**
 * A lista: duas linhas por revisão (o título; a rodada, o estado, a hora, o agente e o projeto), a
 * escolhida marcada. Duas linhas cabem numa janela estreita, e o que ela corta é o fim (o projeto).
 * Mostra o pedaço que cabe na altura, com a escolhida dentro.
 */
export function renderReviewList(
  list: ReviewSummary[] | null,
  options: { index: number; height: number; timeZone: string; now: Date; error: string | null },
): ReactNode {
  if (!list) {
    return h(Text, { color: options.error ? theme.red : theme.muted, wrap: "wrap" }, options.error ? `não carreguei as revisões: ${options.error}` : "carregando as revisões…");
  }
  if (list.length === 0) {
    return h(
      Text,
      { color: theme.muted, wrap: "wrap" },
      "Nenhuma revisão ainda. Os agentes pedem revisão com request_review, depois de implementar e testar; cada pedido aparece aqui.",
    );
  }
  const room = Math.max(Math.floor(options.height / 2), 1);
  const index = Math.min(options.index, list.length - 1);
  const start = Math.min(Math.max(index - room + 1, 0), Math.max(list.length - room, 0));
  const rows = list.slice(start, start + room).flatMap((review, offset) => {
    const chosen = start + offset === index;
    const state = STATES[review.state];
    const check = review.check;
    const where = ` · ${describeWhen(new Date(review.at), options.timeZone, options.now)} · ${review.agent} · ${basename(review.folder)}`;
    return [
      h(
        Text,
        { key: `t-${review.number}`, wrap: "truncate-end" },
        h(Text, { color: theme.accent }, chosen ? "› " : "  "),
        h(Text, { color: theme.muted }, `${review.number}  `),
        h(Text, { bold: chosen }, review.title),
      ),
      check
        ? h(
            Text,
            { key: `d-${review.number}`, wrap: "truncate-end", color: theme.muted },
            `    checagem antes da rodada ${check.round} · `,
            h(Text, { color: CHECK_STATES[check.state].color }, checkStateText(check)),
            where,
          )
        : h(
            Text,
            { key: `d-${review.number}`, wrap: "truncate-end", color: theme.muted },
            `    rodada ${review.round} · `,
            h(Text, { color: state.color }, stateText(review.state, review.blockers)),
            where,
          ),
    ];
  });
  return h(Box, { flexDirection: "column" }, ...rows);
}

/** O detalhe: a expectativa item por item com o último veredito, as rodadas e os achados abertos. */
export function renderReviewDetail(detail: ReviewDetail, options: { width: number; timeZone: string; now: Date }): ReactNode {
  const when = (iso: string) => describeWhen(new Date(iso), options.timeZone, options.now);
  const lines: ReactNode[] = [];
  const section = (key: string, text: string) => lines.push(h(Text, { key: `${key}-gap` }, " "), h(Text, { key, bold: true, color: theme.muted }, text));
  const state = STATES[detail.state];
  const checks = detail.checks ?? [];
  lines.push(
    h(Text, { key: "who", wrap: "wrap" }, h(Text, { bold: true }, `Revisão ${detail.number}`), ` · ${detail.agent} · ${home(detail.folder)}`),
    h(Text, { key: "what", wrap: "wrap" }, `Expectativa ${detail.expectation}, versão ${detail.version}: ${detail.title}`),
  );
  // Sem rodada ainda (só a checagem), não há rodada para mostrar.
  if (detail.rounds.length > 0) {
    lines.push(
      h(
        Text,
        { key: "now", wrap: "wrap" },
        `Rodada ${detail.round}: `,
        h(Text, { color: state.color }, stateText(detail.state, detail.blockers)),
        h(Text, { color: theme.muted }, ` · ${when(detail.at)}`),
      ),
    );
  }
  if (detail.check) {
    const check = detail.check;
    lines.push(
      h(
        Text,
        { key: "check-now", wrap: "wrap" },
        `Checagem antes da rodada ${check.round}: `,
        h(Text, { color: CHECK_STATES[check.state].color }, checkStateText(check)),
        h(Text, { color: theme.muted }, ` · ${when(check.finishedAt ?? check.startedAt ?? check.requestedAt)}`),
      ),
    );
  }

  section("s-items", detail.verdictRound ? `EXPECTATIVA · veredito da rodada ${detail.verdictRound}` : "EXPECTATIVA · sem veredito ainda");
  for (const item of detail.items) {
    const result = item.result ? RESULTS[item.result] : undefined;
    // O texto numa coluna própria: as linhas de continuação de um item longo e a evidência ficam
    // alinhadas sob o começo dele, depois do "✓ E1 ".
    lines.push(
      h(
        Box,
        { key: `i-${item.id}`, flexDirection: "row" },
        // A marca e o id num texto só, que não encolhe: com um texto longo ao lado, o flex tirava uma
        // coluna deles, e o espaço depois do id sumia ("✓ E1Cada").
        h(
          Box,
          { flexShrink: 0 },
          h(Text, null, h(Text, { color: result?.color ?? theme.muted }, ` ${result?.glyph ?? "—"} `), h(Text, { bold: true }, `${item.id} `)),
        ),
        // Quando o ink quebra uma linha bem num espaço, a seguinte começa com ele: sem ele, fica alinhada.
        h(
          Box,
          { flexDirection: "column", flexGrow: 1, flexShrink: 1 },
          h(Transform, { transform: dropWrapSpace }, h(Text, { wrap: "wrap" }, item.expected, item.pending ? h(Text, { color: theme.muted }, " (pendente)") : "")),
          item.evidence ? h(Transform, { transform: dropWrapSpace }, h(Text, { color: theme.muted, wrap: "wrap" }, item.evidence)) : null,
        ),
      ),
    );
  }

  if (checks.length > 0) {
    section("s-checks", "CHECAGENS · antes da rodada");
    for (const check of checks) {
      const took = check.startedAt && check.finishedAt ? ` · ${duration(Math.max(Date.parse(check.finishedAt) - Date.parse(check.startedAt), 0))}` : "";
      lines.push(
        h(
          Text,
          { key: `ck-${check.id}`, wrap: "wrap" },
          ` ${String(check.round).padEnd(3)}${check.commit.slice(0, 7)}  `,
          h(Text, { color: CHECK_STATES[check.state].color }, checkStateText(check)),
          check.state === "error" && check.error ? h(Text, { color: theme.muted }, `: ${check.error}`) : "",
          h(Text, { color: theme.muted }, `${took} · ${when(check.finishedAt ?? check.startedAt ?? check.requestedAt)}`),
        ),
      );
      if (check.state === "failed") lines.push(h(Text, { key: `ckl-${check.id}`, color: theme.muted, wrap: "wrap" }, `    saída inteira: ${home(check.log)}`));
    }
  }

  section("s-rounds", "RODADAS");
  if (detail.rounds.length === 0) lines.push(h(Text, { key: "rd-none", color: theme.muted }, " nenhuma ainda"));
  for (const round of detail.rounds) {
    const roundState = STATES[round.state];
    lines.push(
      h(
        Text,
        { key: `rd-${round.round}`, wrap: "wrap" },
        ` ${String(round.round).padEnd(3)}${round.commit.slice(0, 7)}  `,
        h(Text, { color: roundState.color }, stateText(round.state, round.blockers)),
        round.error ? h(Text, { color: theme.muted }, `: ${round.error}`) : "",
        h(Text, { color: theme.muted }, ` · ${when(round.finishedAt ?? round.startedAt ?? round.requestedAt)}`),
      ),
    );
  }

  const open = detail.findings.filter((finding) => finding.status === "open");
  const resolved = detail.findings.filter((finding) => finding.status === "resolved").length;
  const dropped = detail.findings.filter((finding) => finding.status === "dropped").length;
  section("s-findings", "ACHADOS ABERTOS");
  if (open.length === 0) lines.push(h(Text, { key: "f-none", color: theme.muted }, " nenhum"));
  for (const finding of open) {
    const head = [finding.id, finding.level, finding.angle, finding.location, finding.rule ? `regra ${finding.rule}` : null].filter(Boolean).join(" · ");
    lines.push(
      h(Text, { key: `f-${finding.id}`, wrap: "wrap" }, h(Text, { color: finding.level === "bloqueia" ? theme.red : theme.amber }, ` ${head}`)),
      h(Box, { key: `ft-${finding.id}`, paddingLeft: 3 }, h(Text, { wrap: "wrap" }, finding.text)),
    );
  }
  if (resolved + dropped > 0) {
    const closed = [resolved ? `${resolved} ${resolved === 1 ? "resolvido" : "resolvidos"}` : "", dropped ? `${dropped} não ${dropped === 1 ? "repetido" : "repetidos"}` : ""].filter(Boolean);
    lines.push(h(Text, { key: "f-closed", color: theme.muted, wrap: "wrap" }, ` ${resolved + dropped} ${resolved + dropped === 1 ? "fechou" : "fecharam"}: ${closed.join(", ")}`));
  }
  return h(Box, { flexDirection: "column", width: options.width }, ...lines);
}
