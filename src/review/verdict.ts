import { z } from "zod";
import type { ExpectationItem } from "./expectation-text.ts";

/*
 * O veredito de uma revisão: o bloco "```json hw-veredito" que a skill hw:revisao manda pôr no fim
 * da resposta (formato em agent-skills, skills/revisao/SKILL.md). O neoterm lê o último bloco da
 * resposta, confere a forma e a coerência, e é isso que vai para o log, a tela de revisões e a trava
 * de push (Partes 3 e 4). Um veredito incoerente não passa: "aprovado" com achado que bloqueia
 * abriria a trava de push para um commit que o próprio revisor reprovou.
 */

const Result = z.enum(["atendido", "nao_atendido", "nao_verificavel", "pendente"]);

const VerdictSchema = z
  .object({
    status: z.enum(["aprovado", "mudancas"]),
    commit: z.string().min(7),
    rodada: z.number().int().min(1),
    expectativa: z.array(z.object({ id: z.string().min(1), resultado: Result, evidencia: z.string().optional() }).passthrough()),
    fora_de_escopo_ok: z.boolean().optional(),
    achados: z.array(
      z
        .object({
          id: z.string().optional(),
          regra: z.string().optional(),
          nivel: z.enum(["bloqueia", "sugestao"]),
          angulo: z.string().optional(),
          local: z.string().optional(),
          achado: z.string().min(1),
          evidencia: z.string().optional(),
          sugestao: z.string().optional(),
        })
        .passthrough(),
    ),
    anteriores: z
      .array(z.object({ id: z.string().optional(), local: z.string().optional(), achado: z.string().optional(), resolvido: z.boolean() }).passthrough())
      .optional(),
    telas: z.array(z.string()).optional(),
    descartados: z.array(z.string()).optional(),
  })
  .passthrough();

export type Verdict = z.infer<typeof VerdictSchema>;

const BLOCK = /```json[ \t]+hw-veredito[ \t]*\n([\s\S]*?)\n[ \t]*```/g;

/**
 * O veredito do último bloco do texto, conferido contra o que foi pedido: a rodada, o commit e os
 * itens da versão da expectativa. `problems` diz ao revisor o que consertar.
 */
export function readVerdict(
  text: string,
  expected: { round: number; commit: string; items: readonly ExpectationItem[] },
): { ok: true; verdict: Verdict } | { ok: false; problems: string[] } {
  const blocks = [...text.matchAll(BLOCK)];
  const last = blocks.at(-1);
  if (!last) return { ok: false, problems: ['a resposta não termina com o bloco "```json hw-veredito"'] };
  let raw: unknown;
  try {
    raw = JSON.parse(last[1]!);
  } catch (error) {
    return { ok: false, problems: [`o bloco hw-veredito não é um JSON válido (${(error as Error).message})`] };
  }
  const parsed = VerdictSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      problems: parsed.error.issues.map((issue) => `o campo ${issue.path.join(".") || "(raiz)"} está fora do formato: ${issue.message}`),
    };
  }
  const verdict = parsed.data;
  const problems: string[] = [];
  if (verdict.rodada !== expected.round) problems.push(`"rodada" é ${verdict.rodada}, e esta é a rodada ${expected.round}`);
  const commit = verdict.commit.toLowerCase();
  if (!expected.commit.toLowerCase().startsWith(commit) && !commit.startsWith(expected.commit.toLowerCase())) {
    problems.push(`"commit" é ${verdict.commit}, e o commit pedido é ${expected.commit}`);
  }
  const answered = new Set(verdict.expectativa.map((item) => item.id.toUpperCase()));
  const missing = expected.items.map((item) => item.id).filter((id) => !answered.has(id));
  if (missing.length > 0) problems.push(`"expectativa" não diz o resultado de ${missing.join(", ")}`);
  // O id é a chave do registro dos achados (Parte 4): o mesmo achado mantém o id em todas as rodadas.
  const seen = new Set<string>();
  verdict.achados.forEach((finding, index) => {
    const id = finding.id?.trim() ? findingKey(finding.id) : undefined;
    if (!id) problems.push(`o achado ${index + 1} ("${shorten(finding.achado)}") não tem "id"`);
    else if (seen.has(id)) problems.push(`o id ${id} se repete em "achados"`);
    else seen.add(id);
  });
  (verdict.anteriores ?? []).forEach((entry, index) => {
    if (!entry.id?.trim()) problems.push(`a entrada ${index + 1} de "anteriores" não tem "id" (use o id do achado da rodada passada)`);
  });
  if (verdict.status === "aprovado") {
    const blocking = verdict.achados.filter((finding) => finding.nivel === "bloqueia");
    const failed = verdict.expectativa.filter((item) => item.resultado === "nao_atendido");
    if (blocking.length > 0) problems.push(`"aprovado" com ${blocking.length} ${blocking.length === 1 ? "achado que bloqueia" : "achados que bloqueiam"}`);
    if (failed.length > 0) problems.push(`"aprovado" com ${failed.map((item) => item.id).join(", ")} não atendido`);
  }
  return problems.length > 0 ? { ok: false, problems } : { ok: true, verdict };
}

/** O id de um achado como chave: sem espaços e em maiúsculas ("a1 " e "A1" são o mesmo). */
export function findingKey(id: string): string {
  return id.trim().toUpperCase();
}

function shorten(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 60 ? `${flat.slice(0, 59)}…` : flat;
}

/** Os achados que bloqueiam, numa linha cada: "A1 · src/x.ts:10 · o que está errado". */
export function blockingLines(verdict: Verdict): string[] {
  return verdict.achados
    .filter((finding) => finding.nivel === "bloqueia")
    .map((finding) => [finding.id, finding.local, finding.achado].filter(Boolean).join(" · "));
}
