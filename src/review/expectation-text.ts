/*
 * O texto de uma expectativa, como a skill hw:expectativa manda escrever: Objetivo, Resultados
 * esperados (itens "- E1. …"), Como verificar ("- E1. …", ou "- E1 a E3: …" para vários), Fora de
 * escopo e Regras de negócio (cada uma com a fonte, ou "pendente: …"). Daqui saem os itens que o
 * revisor confere um por um, e a lista do que está fora do formato, para o agente consertar.
 *
 * Aceita as variações comuns de escrita: o título da seção em negrito ou como cabeçalho, com ou sem
 * ponto ou dois-pontos, e o item como "E1.", "E1:" ou "**E1.**".
 */

export type ExpectationItem = {
  /** E1, E2… */
  id: string;
  /** O resultado esperado, como está no texto. */
  expected: string;
  /** Como verificar; null num item pendente sem verificação. */
  verify: string | null;
  /** Depende de uma regra de negócio que a pessoa ainda não respondeu ("pendente: …"). */
  pending: boolean;
};

export type ParsedExpectation = { objective: string; items: ExpectationItem[]; outOfScope: string };

type Section = "objective" | "results" | "verify" | "outOfScope" | "rules";

const SECTIONS: Record<string, Section> = {
  objetivo: "objective",
  "resultados esperados": "results",
  "como verificar": "verify",
  "fora de escopo": "outOfScope",
  "regras de negocio": "rules",
};

const SECTION_LINE = /^\s*(?:#{1,6}\s*(?:\*\*)?|\*\*)\s*(objetivo|resultados esperados|como verificar|fora de escopo|regras de neg[oó]cio)\s*[.:]?\s*(?:\*\*)?\s*[.:]?\s*(.*)$/i;
/**
 * Outro título, sem recuo e fora de bloco de código ("## Expectativa: …", ou um "**Mudanças.**"
 * sozinho na linha): encerra a seção anterior. Uma linha que só começa em negrito é texto.
 */
const OTHER_HEADER = /^(?:#{1,6}\s|\*\*[^*]+\*\*\s*[.:]?\s*$)/;
/** A fonte de uma regra, "(fonte: …)", ou a pergunta que ainda espera a pessoa, "pendente: …". */
const SOURCED = /fonte\s*:|pendente\s*:/i;
/** A seção de regras que diz, inteira, que não há nenhuma ("Nenhuma.", "Não há regras."). */
const NO_RULES = /^(nenhuma|n[ãa]o h[áa]|n\/a|sem regras?)(\s+regras?(\s+de\s+neg[oó]cio)?)?(\s+novas?)?\s*\.?$/i;
/**
 * Item pendente: começa com a marca ("- E3. pendente: …") ou termina com ela entre parênteses
 * ("… (pendente: dias úteis ou corridos?)"). Citar a marca no meio do texto não conta.
 */
const PENDING = /^[\s`*_"']*pendente\s*:|\(\s*pendente\s*:[^)]*\)\s*\.?\s*$/i;
/** Uma linha de cerca de código: três crases ou mais, e a linguagem depois (sem crase). */
const FENCE_LINE = /^\s*(`{3,})([^`]*)$/;
const ITEM_LINE = /^[-*]\s+(?:\*\*)?\s*(E\d+(?:\s*(?:,|\be\b|\ba\b|até|-|–|—)\s*E\d+)*)\s*(?:\*\*)?\s*[.:)]\s*(?:\*\*)?\s*(.*)$/i;
const BULLET = /^[-*]\s+/;

export function parseExpectation(text: string): { ok: true; value: ParsedExpectation } | { ok: false; problems: string[] } {
  const sections = new Map<Section, string[]>();
  const problems: string[] = [];
  let current: Section | undefined;
  const fences = new Fences();
  for (const line of unwrap(text.replace(/\r\n?/g, "\n").split("\n"))) {
    // Dentro de um bloco de código (um comando em "Como verificar"), e na própria cerca, nada é título.
    const inside = fences.inside;
    const fenced = fences.see(line) || inside;
    const header = fenced ? null : SECTION_LINE.exec(line);
    if (header) {
      current = SECTIONS[normalize(header[1]!)];
      if (current) {
        if (sections.has(current)) problems.push(`a seção "${header[1]!.trim()}" aparece duas vezes`);
        sections.set(current, sections.get(current) ?? []);
        if (header[2]!.trim()) sections.get(current)!.push(header[2]!);
        continue;
      }
    }
    if (!fenced && OTHER_HEADER.test(line)) {
      current = undefined;
      continue;
    }
    if (current) sections.get(current)!.push(line);
  }

  const missing: [Section, string][] = [
    ["objective", "Objetivo"],
    ["results", "Resultados esperados"],
    ["verify", "Como verificar"],
    ["outOfScope", "Fora de escopo"],
  ];
  for (const [section, name] of missing) {
    if (!sections.has(section)) problems.push(`falta a seção "${name}"`);
    else if (section !== "results" && section !== "verify" && !body(sections.get(section)!)) problems.push(`a seção "${name}" está vazia`);
  }

  const results = blocks(sections.get("results") ?? []);
  const items: ExpectationItem[] = [];
  for (const block of results) {
    const ids = idsOf(block.ids);
    if (ids.length !== 1) {
      problems.push(`em "Resultados esperados", cada item tem um id só ("${block.ids}")`);
      continue;
    }
    const id = ids[0]!;
    if (items.some((item) => item.id === id)) {
      problems.push(`${id} aparece duas vezes em "Resultados esperados"`);
      continue;
    }
    // No começo do item, ou no fim da última linha dele.
    items.push({ id, expected: block.text, verify: null, pending: PENDING.test(block.text) });
  }
  if (sections.has("results") && items.length === 0) problems.push(`nenhum item "- E1. …" em "Resultados esperados"`);

  for (const block of blocks(sections.get("verify") ?? [])) {
    for (const id of idsOf(block.ids)) {
      const item = items.find((candidate) => candidate.id === id);
      if (!item) {
        problems.push(`"Como verificar" fala de ${id}, que não está em "Resultados esperados"`);
        continue;
      }
      item.verify = item.verify ? `${item.verify}\n${block.text}` : block.text;
    }
  }
  if (sections.has("verify")) {
    for (const item of items) if (!item.verify && !item.pending) problems.push(`${item.id} não diz como verificar`);
  }

  for (const rule of rules(sections.get("rules") ?? [])) {
    if (!SOURCED.test(rule) && !NO_RULES.test(rule)) problems.push(`regra de negócio sem fonte: "${shorten(rule, 80)}"`);
  }

  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    value: { objective: body(sections.get("objective")!), items, outOfScope: body(sections.get("outOfScope")!) },
  };
}

function fenceOf(line: string): { size: number; info: string } | undefined {
  const match = FENCE_LINE.exec(line);
  return match ? { size: match[1]!.length, info: match[2]!.trim() } : undefined;
}

/**
 * Os blocos de código, como o Markdown os lê: um bloco fecha numa cerca sem linguagem, do mesmo
 * tamanho ou maior que a que o abriu; uma cerca menor, ou com linguagem, dentro dele é texto.
 */
class Fences {
  #open: number | undefined;

  get inside(): boolean {
    return this.#open !== undefined;
  }

  /** Se a linha é uma cerca que abre ou fecha um bloco. */
  see(line: string): boolean {
    const fence = fenceOf(line);
    if (!fence) return false;
    if (this.#open === undefined) {
      this.#open = fence.size;
      return true;
    }
    if (!fence.info && fence.size >= this.#open) {
      this.#open = undefined;
      return true;
    }
    return false;
  }
}

/**
 * O texto embrulhado num bloco de código (o agente copiou o modelo da skill, com ou sem uma frase
 * antes): a cerca aberta antes da primeira seção que só fecha depois dela é o embrulho, e sai junto
 * com a que a fecha (a última cerca sem linguagem, do mesmo tamanho ou maior). Um bloco que abre e
 * fecha antes das seções é só um bloco.
 */
function unwrap(lines: string[]): string[] {
  const first = lines.findIndex((line) => SECTION_LINE.test(line));
  if (first < 0) return lines;
  let open: { index: number; size: number } | undefined;
  for (let index = 0; index < first; index++) {
    const fence = fenceOf(lines[index]!);
    if (!fence) continue;
    if (!open) open = { index, size: fence.size };
    else if (!fence.info && fence.size >= open.size) open = undefined;
  }
  if (!open) return lines;
  const wrapper = open;
  const closer = lines.findLastIndex((line, index) => {
    const fence = index > first ? fenceOf(line) : undefined;
    return fence !== undefined && !fence.info && fence.size >= wrapper.size;
  });
  if (closer < 0) return lines;
  return lines.filter((_, index) => index !== wrapper.index && index !== closer);
}

/** "E1 a E3", "E1, E2 e E4": os ids juntos, para as respostas. */
export function describeIds(ids: readonly string[]): string {
  if (ids.length === 0) return "nenhum";
  const numbers = ids.map((id) => Number(id.slice(1)));
  const contiguous = numbers.every((number, index) => index === 0 || number === numbers[index - 1]! + 1);
  if (ids.length > 2 && contiguous) return `${ids[0]} a ${ids.at(-1)}`;
  return ids.length === 1 ? ids[0]! : `${ids.slice(0, -1).join(", ")} e ${ids.at(-1)}`;
}

/** Os itens de uma seção: a linha "- E1. …" e as que a continuam (recuadas, ou que não começam um item). */
function blocks(lines: readonly string[]): { ids: string; text: string }[] {
  const found: { ids: string; lines: string[] }[] = [];
  for (const line of lines) {
    const item = /^\s/.test(line) ? null : ITEM_LINE.exec(line);
    if (item) found.push({ ids: item[1]!, lines: [item[2]!] });
    else if (found.length > 0 && line.trim()) found.at(-1)!.lines.push(line.trim());
  }
  return found.map((block) => ({ ids: block.ids, text: block.lines.join("\n").trim() }));
}

/** "E1 a E3, E5 e E7" → E1, E2, E3, E5, E7. */
function idsOf(spec: string): string[] {
  const ids: string[] = [];
  const pattern = /E(\d+)/gi;
  let previous: { number: number; end: number } | undefined;
  for (let match = pattern.exec(spec); match; match = pattern.exec(spec)) {
    const number = Number(match[1]);
    const between = previous ? spec.slice(previous.end, match.index).trim().toLowerCase() : "";
    if (previous && ["a", "até", "-", "–", "—"].includes(between)) {
      for (let next = previous.number + 1; next <= number; next++) ids.push(`E${next}`);
    } else {
      ids.push(`E${number}`);
    }
    previous = { number, end: match.index + match[0].length };
  }
  return [...new Set(ids)];
}

/**
 * As regras: cada marcador com as linhas que o continuam. Texto solto antes do primeiro marcador
 * (na linha do título, por exemplo) também é uma regra, e também precisa da fonte.
 */
function rules(lines: readonly string[]): string[] {
  const found: string[] = [];
  let open = false;
  const fences = new Fences();
  for (const line of lines) {
    // Um bloco de código nas regras é exemplo, não regra.
    const inside = fences.inside;
    if (fences.see(line) || inside) continue;
    if (!line.trim()) {
      open = false;
      continue;
    }
    if (!/^\s/.test(line) && BULLET.test(line)) {
      found.push(line.replace(BULLET, "").trim());
      open = true;
    } else if (open || (found.length > 0 && /^\s/.test(line))) {
      found[found.length - 1] += ` ${line.trim()}`;
    } else {
      found.push(line.trim());
      open = true;
    }
  }
  return found;
}

function body(lines: readonly string[]): string {
  return lines.join("\n").trim();
}

function normalize(name: string): string {
  return name.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
}

function shorten(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
