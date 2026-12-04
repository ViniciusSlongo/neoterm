import { z } from "zod";
import { agentDir } from "../agents/identity.ts";
import { HISTORY_LIMIT, HISTORY_MAX, type HistoryAuthor, readHistoryMessage, searchHistory } from "../agents/history.ts";
import { forget, MemoryRefused, remember } from "../agents/memory.ts";
import type { Database } from "../db/client.ts";
import type { EventBus } from "../events.ts";
import { AskRefused, type AskResult } from "../agents/ask.ts";
import { describeVersion, ExpectationRefused, getVersion, getExpectation, registerExpectation, reviseExpectation } from "../review/expectations.ts";
import { describeReview, ReviewRefused } from "../review/reviews.ts";
import { describeFindings, FINDINGS_LIMIT, FINDINGS_MAX, localDay, queryFindings } from "../review/findings.ts";
import { FollowupRefused, scheduleFollowup } from "../routines/followups.ts";
import { describeWhen } from "../routines/schedule.ts";
import {
  createRoutine,
  deleteRoutine,
  describeRoutine,
  findRoutine,
  listRoutines,
  RoutineRefused,
  updateRoutine,
} from "../routines/store.ts";
import { type ToolCaller, type ToolDefinition, ToolRefusal } from "./hub.ts";

/* As ferramentas que todo agente recebe: rotinas, retornos e memória. */

const Mode = z.enum(["act", "notify"]);

const CRON_HELP =
  "Expressão cron de 5 campos (minuto hora dia-do-mês mês dia-da-semana), no fuso da pessoa. Ex.: '0 9 * * 1-5' = dias úteis às 9h; '0 17 * * 5' = sexta às 17h; '30 8 1 * *' = dia 1 às 8h30. No máximo uma vez a cada 15 minutos.";

/** Recusas das regras viram texto para o agente; o resto continua erro. */
async function asAnswer<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (
      error instanceof RoutineRefused ||
      error instanceof FollowupRefused ||
      error instanceof MemoryRefused ||
      error instanceof AskRefused ||
      error instanceof ExpectationRefused ||
      error instanceof ReviewRefused
    ) {
      throw new ToolRefusal(`Não deu: ${error.message}.`);
    }
    throw error;
  }
}

export function neotermTools(deps: {
  db: Database;
  bus: EventBus;
  now?: () => Date;
  /** Consultar outro agente; quem monta o motor liga, porque precisa dos turnos. */
  ask?: (caller: ToolCaller, to: string, question: string) => Promise<AskResult>;
  /** Pedir revisão (src/review/reviews.ts); devolve a resposta para o agente. */
  review?: (
    caller: ToolCaller,
    input: { expectation: number; commit: string; base: string; request: string; tested: string; folder?: string },
  ) => Promise<string>;
}): ToolDefinition[] {
  const { db, bus } = deps;
  const now = deps.now ?? (() => new Date());

  const routineOf = async (caller: ToolCaller, ref: string) => {
    const routine = await findRoutine(db, caller.agentId, ref);
    if (!routine) throw new ToolRefusal(`Não achei uma rotina sua chamada "${ref}". Use list_routines para ver as suas.`);
    return routine;
  };

  return [
    {
      name: "create_routine",
      description:
        "Cria uma rotina: algo que você fará sozinho, num horário, até a pessoa desligar. Use quando a pessoa pedir algo recorrente ('todo dia', 'toda sexta às 17h'). A resposta da rotina aparece nesta mesma conversa. Antes de criar, diga em palavras quando ela vai rodar.",
      schema: z.object({
        title: z.string().min(1).describe("Nome curto, ex.: resumo-diario"),
        instruction: z.string().min(1).describe("O que fazer a cada vez, completo, como se você fosse ler sem esta conversa"),
        cron: z.string().min(1).describe(CRON_HELP),
        timezone: z.string().optional().describe("Fuso IANA; sem isto, o da pessoa"),
        mode: Mode.default("act").describe("act = faz o que a rotina pede; notify = só verifica e avisa, sem mudar nada"),
      }),
      run: (caller, args) =>
        asAnswer(async () => {
          const input = args as { title: string; instruction: string; cron: string; timezone?: string; mode: "act" | "notify" };
          const routine = await createRoutine(db, {
            agentId: caller.agentId,
            conversationId: caller.conversationId,
            title: input.title,
            instruction: input.instruction,
            cron: input.cron,
            timezone: input.timezone ?? caller.timeZone,
            mode: input.mode,
            now: now(),
          });
          bus.changed("routines");
          return `Rotina criada: ${describeRoutine(routine, now())}`;
        }),
    },
    {
      name: "list_routines",
      description: "Lista as suas rotinas, ligadas e desligadas, com o próximo horário.",
      schema: z.object({}),
      run: async (caller) => {
        const list = await listRoutines(db, { agentId: caller.agentId });
        if (list.length === 0) return "Você não tem rotinas.";
        return list.map((routine) => `- ${describeRoutine(routine, now())}${routine.group ? ` · no grupo #${routine.group}` : ""}`).join("\n");
      },
    },
    {
      name: "update_routine",
      description: "Muda uma rotina sua: nome, instrução, horário, modo, ou liga/desliga (enabled).",
      schema: z.object({
        routine: z.string().min(1).describe("O id ou o nome da rotina"),
        title: z.string().min(1).optional(),
        instruction: z.string().min(1).optional(),
        cron: z.string().min(1).optional().describe(CRON_HELP),
        timezone: z.string().optional(),
        mode: Mode.optional(),
        enabled: z.boolean().optional(),
      }),
      run: (caller, args) =>
        asAnswer(async () => {
          const { routine: ref, ...patch } = args as { routine: string } & Record<string, unknown>;
          const routine = await routineOf(caller, ref);
          const updated = await updateRoutine(db, routine, patch, now());
          bus.changed("routines");
          return `Rotina atualizada: ${describeRoutine(updated, now())}`;
        }),
    },
    {
      name: "delete_routine",
      description: "Apaga uma rotina sua. Para só pausar, prefira update_routine com enabled=false.",
      schema: z.object({ routine: z.string().min(1).describe("O id ou o nome da rotina") }),
      run: async (caller, args) => {
        const routine = await routineOf(caller, String(args.routine));
        await deleteRoutine(db, routine.id);
        bus.changed("routines");
        return `Rotina ${routine.title} apagada.`;
      },
    },
    {
      name: "schedule_followup",
      description:
        "Agenda um retorno seu: daqui a N minutos você volta a esta conversa, sozinho, com o motivo que deixar aqui. Use para conferir algo depois ('vejo o build de novo em 1 hora'). Entre 1 minuto e 7 dias.",
      schema: z.object({
        minutes: z.number().int().min(1).max(7 * 24 * 60).describe("Daqui a quantos minutos"),
        reason: z.string().min(1).describe("Por que vai voltar, numa frase"),
        instruction: z.string().optional().describe("O que fazer ao voltar, se for mais que o motivo"),
      }),
      run: (caller, args) =>
        asAnswer(async () => {
          const input = args as { minutes: number; reason: string; instruction?: string };
          const followup = await scheduleFollowup(db, {
            agentId: caller.agentId,
            conversationId: caller.conversationId,
            minutes: input.minutes,
            reason: input.reason,
            ...(input.instruction ? { instruction: input.instruction } : {}),
            now: now(),
          });
          bus.changed("routines");
          return `Retorno agendado para ${describeWhen(followup.dueAt, caller.timeZone, now())}: ${followup.reason}`;
        }),
    },
    ...(deps.ask
      ? [
          {
            name: "ask_agent",
            description:
              "Consulta outro agente do neoterm. Use quando a resposta depende do trabalho, das pastas ou do que outro agente sabe. Ele responde num turno dele, e a troca fica registrada na conversa dele com a pessoa. Se ele estiver livre e responder em uns 45 s, a resposta volta na chamada. Se ele estiver ocupado ou pausado, a pergunta entra na fila dele e a chamada volta na hora; se ele demorar, a chamada volta antes da resposta. Nos dois casos, a resposta chega depois nesta conversa e você é acordado para continuar: não pergunte de novo. Uma pergunta que não sai da fila em 24 h volta para você sem resposta.",
            schema: z.object({
              agent: z.string().min(1).describe("O nome (slug) do agente a consultar"),
              question: z.string().min(1).describe("A pergunta, completa: ele não vê esta conversa"),
            }),
            run: (caller: ToolCaller, args: Record<string, unknown>) =>
              asAnswer(async () => {
                const result = await deps.ask!(caller, String(args.agent), String(args.question));
                if (result.status === "answered") return `${String(args.agent).replace(/^@/, "")} respondeu:\n\n${result.text}`;
                if (result.status === "queued") return `Na fila: ${result.reason}.`;
                return result.status === "pending" ? `Resposta a caminho: ${result.reason}.` : `Sem resposta: ${result.reason}.`;
              }),
          } satisfies ToolDefinition,
        ]
      : []),
    {
      name: "register_expectation",
      description:
        "Registra a expectativa de uma tarefa que vai terminar em commit, antes de editar qualquer arquivo: o texto da skill hw:expectativa (Objetivo, Resultados esperados com itens E1, E2…, Como verificar, Fora de escopo e Regras de negócio com a fonte). Devolve o número dela: é a versão registrada que o revisor confere. Para mudar depois, use revise_expectation.",
      schema: z.object({
        title: z.string().min(1).describe("O título curto da tarefa"),
        folder: z.string().min(1).describe("A pasta do projeto, um caminho absoluto"),
        text: z.string().min(1).describe("O texto inteiro da expectativa, no formato da skill hw:expectativa"),
      }),
      run: (caller, args) =>
        asAnswer(async () => {
          const input = args as { title: string; folder: string; text: string };
          const { expectation, version } = await registerExpectation(db, {
            agent: { id: caller.agentId, slug: caller.slug },
            title: input.title,
            folder: input.folder,
            text: input.text,
          });
          return `Expectativa ${expectation.number} registrada (${describeVersion(version)}). Use o número ${expectation.number} ao pedir revisão; para mudar a expectativa, revise_expectation.`;
        }),
    },
    {
      name: "revise_expectation",
      description:
        "Grava uma versão nova de uma expectativa que você registrou, quando o pedido mudou ou um item estava errado. A versão anterior fica guardada. Diga o que mudou, por quê e quem pediu. Nunca mude a expectativa para caber no que o código acabou fazendo.",
      schema: z.object({
        expectation: z.number().int().min(1).describe("O número da expectativa"),
        text: z.string().min(1).describe("O texto inteiro da versão nova"),
        what: z.string().min(1).describe("O que mudou"),
        why: z.string().min(1).describe("Por quê"),
        requested_by: z.string().min(1).describe("Quem pediu: a pessoa (com a data), o revisor (com o achado) ou você"),
      }),
      run: (caller, args) =>
        asAnswer(async () => {
          const input = args as { expectation: number; text: string; what: string; why: string; requested_by: string };
          const { expectation, version, removed } = await reviseExpectation(db, {
            agentId: caller.agentId,
            number: input.expectation,
            text: input.text,
            what: input.what,
            why: input.why,
            by: input.requested_by,
          });
          const gone = removed.length === 0 ? "" : removed.length === 1 ? ` Saiu o item ${removed[0]}.` : ` Saíram os itens ${removed.join(", ")}.`;
          return `Expectativa ${expectation.number}: ${describeVersion(version)} registrada. A versão ${version.version - 1} continua guardada.${gone}`;
        }),
    },
    {
      name: "get_expectation",
      description:
        "Lê uma expectativa registrada: o texto da versão atual (ou de uma versão pedida), o histórico das mudanças (o que mudou, por quê e quem pediu) e as rodadas da revisão, com o commit aprovado. Use ao retomar uma tarefa ou para conferir a expectativa de uma revisão.",
      schema: z.object({
        expectation: z.number().int().min(1).describe("O número da expectativa"),
        version: z.number().int().min(1).optional().describe("Uma versão; sem isto, a atual"),
      }),
      run: (caller, args) =>
        asAnswer(async () => {
          const input = args as { expectation: number; version?: number };
          const { expectation, version } = await getVersion(db, input.expectation, input.version);
          const { versions } = await getExpectation(db, input.expectation);
          const when = (date: Date) => describeWhen(date, caller.timeZone, now());
          const history = versions
            .filter((entry) => entry.version > 1)
            .map((entry) => `- versão ${entry.version}, ${when(entry.createdAt)}: ${entry.changeWhat} Por quê: ${entry.changeWhy} Quem pediu: ${entry.changeBy}`);
          const review = await describeReview(db, expectation.number);
          return [
            `Expectativa ${expectation.number}: ${expectation.title}`,
            `Projeto: ${expectation.folder} · registrada por ${expectation.agentSlug}, ${when(expectation.createdAt)} · ${versions.length} ${versions.length === 1 ? "versão" : "versões"}`,
            `Esta é a ${describeVersion(version)}${version.version === versions.length ? " (a atual)" : ""}.`,
            "",
            version.text,
            ...(history.length ? ["", "Mudanças:", ...history] : []),
            ...(review.length ? ["", ...review] : []),
          ].join("\n");
        }),
    },
    {
      name: "list_findings",
      description:
        "Lista os achados das revisões do neoterm, de todos os projetos: cada achado de cada revisão uma vez só, com o estado (aberto, resolvido ou não repetido numa rodada seguinte). Filtra por projeto, ângulo, nível, autor e período; os mais recentes primeiro, com a contagem por nível e por ângulo. Use para ver o que as revisões têm apontado, como numa rotina semanal de qualidade.",
      schema: z.object({
        folder: z.string().optional().describe("A pasta do projeto"),
        angle: z.string().optional().describe("O ângulo: bugs, regra_de_negocio, seguranca, banco, testes, simplicidade, telas ou escopo"),
        level: z.enum(["bloqueia", "sugestao"]).optional().describe("O nível"),
        author: z.string().optional().describe("O agente que pediu a revisão (o autor do código)"),
        since: z.string().optional().describe("Desde esta data, inclusive: AAAA-MM-DD, no fuso da pessoa, pela data em que o achado apareceu"),
        until: z.string().optional().describe("Até esta data, inclusive: AAAA-MM-DD"),
        limit: z.number().int().min(1).max(FINDINGS_MAX).optional().describe(`Quantos achados mostrar (${FINDINGS_LIMIT} sem dizer)`),
      }),
      run: (caller, args) =>
        asAnswer(async () => {
          const input = args as { folder?: string; angle?: string; level?: "bloqueia" | "sugestao"; author?: string; since?: string; until?: string; limit?: number };
          const day = (value: string | undefined, label: string) => {
            if (!value?.trim()) return undefined;
            const bounds = localDay(value, caller.timeZone);
            if (!bounds) throw new ReviewRefused(`"${label}" é uma data AAAA-MM-DD, como 2026-11-23; recebi "${value}"`);
            return bounds;
          };
          const since = day(input.since, "since")?.start;
          const until = day(input.until, "until")?.end;
          if (since && until && since > until) throw new ReviewRefused('"since" vem depois de "until"');
          const result = await queryFindings(db, {
            ...(input.folder ? { folder: input.folder } : {}),
            ...(input.angle ? { angle: input.angle } : {}),
            ...(input.level ? { level: input.level } : {}),
            ...(input.author ? { author: input.author } : {}),
            ...(since ? { since } : {}),
            ...(until ? { until } : {}),
            ...(input.limit ? { limit: input.limit } : {}),
          });
          return describeFindings(result, { timeZone: caller.timeZone, now: now() });
        }),
    },
    ...(deps.review
      ? [
          {
            name: "request_review",
            description:
              "Pede a revisão de um commit, depois de implementar e testar: o revisor roda numa sessão própria, na pasta da expectativa, com a skill hw:revisao, e confere o commit contra a expectativa registrada (register_expectation). A chamada volta na hora; o veredito chega depois nesta conversa e você é acordado para continuar: não peça de novo. Para a rodada seguinte, depois de corrigir, chame de novo com a mesma expectativa: o revisor continua na mesma sessão, com o veredito anterior. Não mande sua opinião sobre o resultado.",
            schema: z.object({
              expectation: z.number().int().min(1).describe("O número da expectativa registrada"),
              commit: z.string().min(1).describe("O commit a revisar"),
              base: z.string().min(1).describe("O commit base, ou a branch de origem"),
              request: z.string().min(1).describe("O pedido original da tarefa, nas palavras de quem pediu"),
              tested: z.string().min(1).describe("Como você testou: comandos, resultados, o que não deu para testar"),
              folder: z.string().optional().describe("A pasta do projeto; se mandar, tem que ser a da expectativa"),
            }),
            run: (caller: ToolCaller, args: Record<string, unknown>) =>
              asAnswer(() =>
                deps.review!(caller, args as { expectation: number; commit: string; base: string; request: string; tested: string; folder?: string }),
              ),
          } satisfies ToolDefinition,
        ]
      : []),
    {
      name: "remember",
      description:
        "Guarda um fato durável na sua memória (MEMORY.md), que você verá em toda conversa: preferências da pessoa, nomes, onde fica cada coisa. Não use para o que só vale nesta conversa.",
      schema: z.object({ fact: z.string().min(1).describe("O fato, numa frase") }),
      run: (caller, args) =>
        asAnswer(async () => {
          const result = await remember(agentDir(caller.slug), String(args.fact), now(), caller.timeZone);
          return `${result[0]?.toUpperCase()}${result.slice(1)}.`;
        }),
    },
    {
      name: "search_history",
      description:
        "Procura nas mensagens antigas desta conversa, palavra por palavra: o que a pessoa disse, o que você respondeu e os avisos do neoterm. Use quando o resumo de uma compactação não tiver um detalhe. Com query, devolve as mais recentes que têm todas as palavras (sem ligar para maiúsculas nem acentos), cada uma com um id; com id, a mensagem inteira.",
      schema: z.object({
        query: z.string().optional().describe("As palavras a procurar; todas precisam estar na mensagem"),
        id: z.string().optional().describe("O id de uma mensagem, como a busca mostra, para ler a mensagem inteira"),
        author: z.enum(["pessoa", "agente", "neoterm"]).optional().describe("Só as mensagens deste autor"),
        limit: z.number().int().min(1).max(HISTORY_MAX).optional().describe(`Quantas devolver (padrão ${HISTORY_LIMIT}, até ${HISTORY_MAX})`),
      }),
      run: async (caller, args) => {
        const id = typeof args.id === "string" ? args.id.trim() : "";
        const query = typeof args.query === "string" ? args.query.trim() : "";
        if (id) return readHistoryMessage(db, caller.conversationId, id, caller.timeZone);
        if (!query) throw new ToolRefusal("Não deu: mande query (as palavras a procurar) ou id (a mensagem a ler).");
        return searchHistory(
          db,
          caller.conversationId,
          {
            query,
            ...(typeof args.author === "string" ? { author: args.author as HistoryAuthor } : {}),
            ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
          },
          caller.timeZone,
        );
      },
    },
    {
      name: "forget",
      description: "Tira da sua memória as linhas que contêm um trecho de texto.",
      schema: z.object({ text: z.string().min(1).describe("Um trecho da linha a esquecer") }),
      run: (caller, args) =>
        asAnswer(async () => {
          const removed = await forget(agentDir(caller.slug), String(args.text));
          return removed > 0 ? `Esqueci ${removed} linha(s).` : "Nada na memória com esse texto.";
        }),
    },
  ];
}
