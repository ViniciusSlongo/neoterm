import assert from "node:assert/strict";
import { describe, it } from "node:test";

const { parseExpectation } = await import("../src/review/expectation-text.ts");

const VALID = `## Expectativa: filtro por status

**Objetivo.** A lista de pedidos filtra por status.

**Resultados esperados.**
- E1. Com o filtro "aberto", a lista mostra só os pedidos abertos.
- E2. O filtro fica na URL:
  - ao recarregar, continua aplicado;
  - ao limpar, sai da URL.
- E3. pendente: o filtro "atrasado" conta dias úteis ou corridos?

**Como verificar.**
- E1 a E2: teste de tela com três pedidos, um de cada status.
- E2. Recarregar a página com ?status=aberto.

**Fora de escopo.** A exportação em CSV.

**Regras de negócio.**
- Pedido aberto é o que não foi faturado (fonte: a pessoa em 28/11/2026).
- pendente: atrasado em dias úteis ou corridos?

**Mudanças.**
- 29/11: E2 acrescentado.
`;

describe("o texto da expectativa", () => {
  it("lê os itens, o que se espera, como verificar e os pendentes", () => {
    const parsed = parseExpectation(VALID);
    assert.ok(parsed.ok, parsed.ok ? "" : parsed.problems.join("; "));
    assert.equal(parsed.value.objective, "A lista de pedidos filtra por status.");
    assert.equal(parsed.value.outOfScope, "A exportação em CSV.");
    assert.deepEqual(
      parsed.value.items.map((item) => [item.id, item.pending]),
      [
        ["E1", false],
        ["E2", false],
        ["E3", true],
      ],
    );
    assert.equal(parsed.value.items[1]!.expected, "O filtro fica na URL:\n- ao recarregar, continua aplicado;\n- ao limpar, sai da URL.");
    assert.equal(parsed.value.items[1]!.verify, "teste de tela com três pedidos, um de cada status.\nRecarregar a página com ?status=aberto.");
    assert.equal(parsed.value.items[0]!.verify, "teste de tela com três pedidos, um de cada status.");
    assert.equal(parsed.value.items[2]!.verify, null, "o pendente pode ficar sem verificação");
  });

  it("aceita as variações comuns: cabeçalho, dois-pontos, item em negrito, lista de ids", () => {
    const parsed = parseExpectation(`### Objetivo
O relatório sai em PDF.

### Resultados esperados:
- **E1.** O botão gera o PDF.
- E2: O PDF tem o logo.
* E3) O nome do arquivo tem a data.

**Como verificar:**
- E1, E2 e E3: gerar um relatório de teste.

**Fora de escopo**: o envio por e-mail.
`);
    assert.ok(parsed.ok, parsed.ok ? "" : parsed.problems.join("; "));
    assert.deepEqual(
      parsed.value.items.map((item) => [item.id, item.verify]),
      [
        ["E1", "gerar um relatório de teste."],
        ["E2", "gerar um relatório de teste."],
        ["E3", "gerar um relatório de teste."],
      ],
    );
    assert.equal(parsed.value.outOfScope, "o envio por e-mail.");
  });

  it("diz tudo o que está fora do formato, de uma vez", () => {
    const parsed = parseExpectation(`**Resultados esperados.**
- E1. Uma coisa.
- E1. Repetida.
- E2. Sem verificação.

**Como verificar.**
- E1. Rodar.
- E7. Um item que não existe.

**Regras de negócio.**
- Desconto de 10% para clientes antigos.
`);
    assert.equal(parsed.ok, false);
    assert.deepEqual(parsed.ok ? [] : parsed.problems, [
      'falta a seção "Objetivo"',
      'falta a seção "Fora de escopo"',
      'E1 aparece duas vezes em "Resultados esperados"',
      '"Como verificar" fala de E7, que não está em "Resultados esperados"',
      "E2 não diz como verificar",
      'regra de negócio sem fonte: "Desconto de 10% para clientes antigos."',
    ]);
  });

  it("a regra precisa de \"fonte:\" ou \"pendente:\"; a palavra solta não basta", () => {
    const base = "**Objetivo.** x\n\n**Resultados esperados.**\n- E1. y\n\n**Como verificar.**\n- E1. z\n\n**Fora de escopo.** a\n\n";
    const loose = parseExpectation(`${base}**Regras de negócio.**\n- Pedido pendente não entra no faturamento.\n- O IR é retido na fonte acima de R$ 10 mil.\n`);
    assert.deepEqual(loose.ok ? [] : loose.problems, [
      'regra de negócio sem fonte: "Pedido pendente não entra no faturamento."',
      'regra de negócio sem fonte: "O IR é retido na fonte acima de R$ 10 mil."',
    ]);
    // Na linha do título também é regra; "Nenhuma" diz que não há.
    const inline = parseExpectation(`${base}**Regras de negócio.** Desconto de 10% para clientes antigos.\n`);
    assert.deepEqual(inline.ok ? [] : inline.problems, ['regra de negócio sem fonte: "Desconto de 10% para clientes antigos."']);
    for (const none of ["Nenhuma.", "Nenhuma regra nova.", "Não há.", "Não há regras.", "N/A", "Sem regras.", "Nenhuma regra de negócio."]) {
      assert.ok(parseExpectation(`${base}**Regras de negócio.** ${none}\n`).ok, none);
    }
    // "Nenhuma" só vale inteira: uma regra que começa com a palavra precisa da fonte.
    for (const rule of ["Nenhuma cobrança antes da entrega.", "Sem regra de arredondamento: o valor é truncado.", "N/A para clientes do exterior."]) {
      const parsed = parseExpectation(`${base}**Regras de negócio.**\n- ${rule}\n`);
      assert.deepEqual(parsed.ok ? [] : parsed.problems, [`regra de negócio sem fonte: "${rule}"`], rule);
    }
    const glued = parseExpectation(`${base}**Regras de negócio.** Nenhuma nova.\nDesconto de 10% para clientes antigos.\n`);
    assert.equal(glued.ok, false);
    // Uma linha que só começa em negrito não encerra a seção: a regra depois dela é conferida.
    const bold = parseExpectation(`${base}**Regras de negócio.**\n**Atenção:** valem só para o Brasil.\n- Desconto de 10% para clientes antigos.\n`);
    assert.equal(bold.ok, false);
  });

  it("um comentário num bloco de código não é título", () => {
    const parsed = parseExpectation(
      "**Objetivo.** x\n\n**Resultados esperados.**\n- E1. y\n- E2. w\n\n**Como verificar.**\n- E1. rodar:\n  ```sh\n  # cria o banco\n  npm run db\n  ```\n- E2. rodar o outro.\n\n**Fora de escopo.** a",
    );
    assert.ok(parsed.ok, parsed.ok ? "" : parsed.problems.join("; "));
    assert.equal(parsed.value.items[1]!.verify, "rodar o outro.");
    // O bloco sem recuo, com o comentário no começo da linha.
    const flush = parseExpectation(
      "**Objetivo.** x\n\n**Resultados esperados.**\n- E1. y\n- E2. w\n\n**Como verificar.**\n- E1. rodar:\n```sh\n# cria o banco\nnpm run db\n```\n- E2. rodar o outro.\n\n**Fora de escopo.** a",
    );
    assert.ok(flush.ok, flush.ok ? "" : flush.problems.join("; "));
    assert.match(flush.value.items[0]!.verify!, /# cria o banco/);
  });

  it("pendente é o item que começa com a marca ou termina com ela entre parênteses, não o que só a cita", () => {
    const parsed = parseExpectation(
      '**Objetivo.** x\n\n**Resultados esperados.**\n- E1. pendente: dias úteis ou corridos?\n- E2. O prazo vence no dia 10 (pendente: conta o sábado?)\n- E3. A ferramenta recusa o texto sem a marca "pendente:" nas regras.\n\n**Como verificar.**\n- E3. teste.\n\n**Fora de escopo.** a',
    );
    assert.ok(parsed.ok, parsed.ok ? "" : parsed.problems.join("; "));
    assert.deepEqual(parsed.value.items.map((item) => [item.id, item.pending]), [
      ["E1", true],
      ["E2", true],
      ["E3", false],
    ]);
  });

  it("a cerca de fora, aberta antes das seções, não desliga a conferência depois dela; os blocos de dentro continuam blocos", () => {
    const inside = "**Objetivo.** x\n\n**Resultados esperados.**\n- E1. y\n\n**Como verificar.**\n- E1. rodar:\n```sh\n# cria o banco\nnpm run db\n```\n\n**Fora de escopo.** a";
    // As regras ficam depois da cerca de fora: continuam conferidas.
    const after = parseExpectation(`A expectativa:\n\`\`\`markdown\n${inside}\n\`\`\`\n\n**Regras de negócio.**\n- Desconto de 10% para clientes antigos.\n`);
    assert.deepEqual(after.ok ? [] : after.problems, ['regra de negócio sem fonte: "Desconto de 10% para clientes antigos."']);
    const wrapped = parseExpectation(`A expectativa:\n\`\`\`markdown\n${inside}\n\`\`\``);
    assert.ok(wrapped.ok, wrapped.ok ? "" : wrapped.problems.join("; "));
    assert.match(wrapped.value.items[0]!.verify!, /# cria o banco/);
    assert.equal(wrapped.value.outOfScope, "a");
  });

  it("o embrulho de 4 crases com blocos dentro, e um bloco fechado antes das seções, não escondem nada", () => {
    const inside = "**Objetivo.** x\n\n**Resultados esperados.**\n- E1. y\n\n**Como verificar.**\n- E1. rodar:\n```sh\nnpm test\n```\n\n**Fora de escopo.** a";
    const four = parseExpectation(`A expectativa:\n\`\`\`\`markdown\n${inside}\n\`\`\`\``);
    assert.ok(four.ok, four.ok ? "" : four.problems.join("; "));
    assert.equal(four.value.outOfScope, "a");
    assert.match(four.value.items[0]!.verify!, /npm test/);
    const preamble = parseExpectation(`Rodei antes:\n\`\`\`sh\ngit log\n\`\`\`\n\n${inside}`);
    assert.ok(preamble.ok, preamble.ok ? "" : preamble.problems.join("; "));
    // As regras depois do embrulho de 4 crases continuam conferidas.
    const after = parseExpectation(`\`\`\`\`markdown\n${inside}\n\`\`\`\`\n\n**Regras de negócio.**\n- Desconto de 10% para clientes antigos.\n`);
    assert.deepEqual(after.ok ? [] : after.problems, ['regra de negócio sem fonte: "Desconto de 10% para clientes antigos."']);
  });

  it("um item cuja última linha termina com \"(pendente: …)\" é pendente", () => {
    const parsed = parseExpectation(
      "**Objetivo.** x\n\n**Resultados esperados.**\n- E1. Prazo de recurso:\n  - vence em 15 dias úteis;\n  - o sábado conta (pendente: a pessoa confirma?)\n- E2. Outro.\n\n**Como verificar.**\n- E2. teste.\n\n**Fora de escopo.** a",
    );
    assert.ok(parsed.ok, parsed.ok ? "" : parsed.problems.join("; "));
    assert.deepEqual(parsed.value.items.map((item) => [item.id, item.pending]), [
      ["E1", true],
      ["E2", false],
    ]);
  });

  it("uma frase antes do bloco de código, ou espaço depois da linguagem, não esconde as seções", () => {
    const sections = "**Objetivo.** x\n\n**Resultados esperados.**\n- E1. y\n\n**Como verificar.**\n- E1. z\n\n**Fora de escopo.** a\n\n**Regras de negócio.** Nenhuma.";
    assert.ok(parseExpectation(`A expectativa:\n\n\`\`\`markdown\n${sections}\n\`\`\``).ok);
    const spaced = parseExpectation(`\`\`\`markdown \n${sections}\n\`\`\``);
    assert.ok(spaced.ok);
    // Sem as regras, a cerca de fechar cairia no "Fora de escopo" se o bloco não fosse tirado.
    const lastOutOfScope = parseExpectation(`\`\`\`markdown \n${sections.replace("\n\n**Regras de negócio.** Nenhuma.", "")}\n\`\`\``);
    assert.equal(lastOutOfScope.ok && lastOutOfScope.value.outOfScope, "a");
  });

  it("recusa uma seção repetida e aceita o texto dentro de um bloco de código", () => {
    const twice = parseExpectation("**Objetivo.** x\n\n**Resultados esperados.**\n- E1. y\n\n**Como verificar.**\n- E1. z\n\n**Fora de escopo.** a\n\n**Fora de escopo.** b");
    assert.deepEqual(twice.ok ? [] : twice.problems, ['a seção "Fora de escopo" aparece duas vezes']);
    const fenced = parseExpectation("```markdown\n**Objetivo.** x\n\n**Resultados esperados.**\n- E1. y\n\n**Como verificar.**\n- E1. z\n\n**Fora de escopo.** a\n```");
    assert.ok(fenced.ok);
    assert.equal(fenced.value.outOfScope, "a", "sem a cerca do bloco");
  });

  it("recusa sem itens, com seção vazia e com mais de um id num resultado", () => {
    const empty = parseExpectation("**Objetivo.**\n\n**Resultados esperados.**\nnada\n\n**Como verificar.**\n\n**Fora de escopo.** nada");
    assert.deepEqual(empty.ok ? [] : empty.problems, ['a seção "Objetivo" está vazia', 'nenhum item "- E1. …" em "Resultados esperados"']);
    const merged = parseExpectation("**Objetivo.** x\n\n**Resultados esperados.**\n- E1 a E2: duas coisas.\n\n**Como verificar.**\n- E1. y\n\n**Fora de escopo.** z");
    assert.equal(merged.ok, false);
    assert.match(merged.ok ? "" : merged.problems[0]!, /cada item tem um id só/);
  });
});
