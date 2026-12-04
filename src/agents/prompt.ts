import { join } from "node:path";
import { USER_FILE, readOptional } from "../config.ts";
import { type AgentDefinition, MEMORY_FILE } from "./identity.ts";

/*
 * O que vai junto do prompt de sistema do Claude Code em cada turno (`--append-system-prompt`).
 * Cada parte numa tag própria, no espírito do OpenBot: identidade, função, onde trabalha, o que
 * sabe de você, a própria memória, se tem alguém olhando e que dia é hoje.
 */

export type RunMode = "interactive" | "unattended";

export type PromptContext = {
  mode: RunMode;
  now: Date;
  timeZone: string;
  /** Uma rotina que só avisa: verifica e informa, sem mudar nada. */
  readOnly?: boolean;
  /** Tem as ferramentas do neoterm (rotinas, retornos, memória). */
  neotermTools?: boolean;
  /** Os agentes que ele pode consultar com ask_agent; ausente quando não pode (respondendo a uma consulta). */
  colleagues?: { slug: string; title: string }[];
  /** Contexto a mais, como o do grupo em que está. */
  extra?: string;
  /** O modo do time (o MODO.md das skills do time), igual para todos os agentes. */
  teamMode?: string;
  /** Depois de uma compactação: o que a pessoa escreveu até ela, palavra por palavra (person-thread.ts). */
  personMessages?: string;
};

export async function buildSystemPrompt(
  agent: AgentDefinition,
  context: PromptContext,
): Promise<string> {
  const [aboutPerson, memory] = await Promise.all([
    readOptional(USER_FILE),
    readOptional(join(agent.dir, MEMORY_FILE)),
  ]);
  return renderSystemPrompt(agent, context, { aboutPerson, memory });
}

export function renderSystemPrompt(
  agent: AgentDefinition,
  context: PromptContext,
  files: { aboutPerson?: string; memory?: string },
): string {
  const named = agent.title ? `${agent.name}, ${agent.title}` : agent.name;
  const sections = [
    tag(
      "identity",
      `Você é ${named}. Quem fala com você te chama de "${agent.name}". Um pedido para ${agent.name} é um pedido para você: responda você mesmo.`,
    ),
    tag(
      "role",
      `${agent.role}\n\nSua função vale em toda conversa, e cada mensagem diz a tarefa dentro dela. O que a pessoa diz na conversa vem antes do que estiver na sua memória. Responda no idioma da pessoa.`,
    ),
    tag("workspace", workspaceText(agent)),
    context.teamMode ? tag("team_mode", context.teamMode) : "",
    context.extra ? context.extra.trim() : "",
    files.aboutPerson ? tag("about_the_person", files.aboutPerson) : "",
    files.memory ? tag("memory", files.memory) : "",
    context.personMessages ? tag("person_messages", context.personMessages) : "",
    context.neotermTools ? tag("neoterm_tools", toolsText(context.colleagues)) : "",
    tag("compact_instructions", COMPACT_INSTRUCTIONS),
    tag("run_mode", runModeText(context.mode, context.readOnly)),
    tag("today", `Hoje é ${formatDate(context.now, context.timeZone)} (fuso ${context.timeZone}).`),
  ];
  return sections.filter(Boolean).join("\n\n");
}

/*
 * O QUE O RESUMO DA COMPACTAÇÃO GUARDA. O resumo do Claude Code é feito para código e reescreve o
 * resumo anterior a cada compactação: perde decisões, perguntas numeradas e o estado da tarefa. O
 * resumidor segue uma seção "Compact Instructions" que ache no contexto (conferido em 04/12/2026, no
 * Claude Code 2.1.335, num `claude -p` com /compact), então ela vai no prompt de todo turno. Dentro
 * de "Pending Tasks", porque o resumo é escrito em partes, e só uma delas escreve essa seção: o bloco
 * sai uma vez. Copiar o que continua valendo, em vez de resumir de novo, é o que mais preserva de uma
 * compactação para a outra (Factory, "anchored iterative summarization").
 */
export const COMPACT_INSTRUCTIONS = [
  "## Compact Instructions",
  "Isto vale só quando o Claude Code resumir esta conversa para compactá-la.",
  'Na seção de tarefas pendentes do resumo (Pending Tasks), escreva um bloco "Estado para continuar", com:',
  "- Decisões: o que ficou decidido, por quê e quem decidiu (a pessoa, você, a revisão).",
  "- Perguntas: as que você fez à pessoa e ela ainda não respondeu, com a numeração que você usou. As respondidas viram decisão, com a pergunta e a resposta.",
  "- Compromissos: o que você disse que faria, para quem e quando.",
  "- Estado da tarefa, quando houver: expectativa (número e versão), revisão (rodada e veredito), commit, branch ou worktree, push e deploy.",
  "- Arquivos: cada arquivo criado ou alterado, com o caminho completo e o que mudou.",
  "Se a conversa já começou de um resumo anterior, copie desse bloco o que continua valendo e atualize o resto; não resuma de novo o que já estava resumido. Escreva números, nomes, caminhos e commits exatamente como estão.",
].join("\n");

function workspaceText(agent: AgentDefinition): string {
  if (agent.folders.length === 0) return `Sua pasta de trabalho é ${agent.workspace}.`;
  const lines = ["Seu escopo são estas pastas do computador. Trabalhe só dentro delas:"];
  for (const folder of agent.folders) {
    lines.push(`- ${folder}`);
  }
  return lines.join("\n");
}

function runModeText(mode: RunMode, readOnly = false): string {
  const base =
    mode === "interactive"
      ? "A pessoa está acompanhando esta conversa agora."
      : "Ninguém está acompanhando agora: você está trabalhando sozinho. Se faltar algo que só a pessoa resolve, diga o que faltou e siga com o que der.";
  return `${base}${readOnly ? "\nEsta execução só avisa: leia, verifique e informe, sem mudar nada." : ""}`;
}

function toolsText(colleagues?: { slug: string; title: string }[]): string {
  const lines = [
    "Além das ferramentas de trabalho, você tem as do neoterm (mcp__neoterm__*):",
    "- create_routine, list_routines, update_routine, delete_routine: quando a pessoa pedir algo recorrente (\"todo dia\", \"toda sexta às 17h\"), crie uma rotina em vez de só prometer. Diga em palavras quando ela vai rodar.",
    "- schedule_followup: para voltar a esta conversa sozinho daqui a um tempo.",
    "- remember e forget: para fatos duráveis sobre a pessoa ou o trabalho, não para o que só vale agora.",
    "- register_expectation, revise_expectation e get_expectation: a expectativa de cada tarefa que vai terminar em commit (skill hw:expectativa), registrada antes de editar; mudança só com o que mudou, por quê e quem pediu.",
    "- request_review: depois de implementar e testar, pede a revisão do commit contra a expectativa registrada; o veredito chega depois nesta conversa e você é acordado para continuar. Na terceira rodada seguida sem aprovação, a decisão vai para a pessoa. O git dos agentes só sobe o commit aprovado numa revisão do neoterm (suba exatamente esse commit); o push manual da pessoa passa.",
    "- list_findings: os achados das revisões de todos os projetos, por projeto, ângulo, nível, autor e período.",
    "Serviços que você deixar rodando (servidores, watchers, processos em segundo plano) ficam marcados como seus: a pessoa vê quanto gastam e pode encerrar. Quando um trabalho acabar, encerre o que não precisa mais ficar de pé.",
  ];
  if (colleagues && colleagues.length > 0) {
    const names = colleagues.map((colleague) => (colleague.title ? `${colleague.slug} (${colleague.title})` : colleague.slug)).join(", ");
    lines.push(
      `- ask_agent: para consultar outro agente quando a resposta depende do trabalho ou do escopo dele. Os outros agentes: ${names}. Se ele estiver ocupado ou pausado, a pergunta entra na fila dele (e volta para você se não sair em 24 h); se ele demorar, a chamada volta antes da resposta. Nos dois casos, a resposta chega depois nesta conversa e você é acordado para continuar: não pergunte de novo. Dentro de um grupo, prefira chamar com @nome.`,
    );
  }
  return lines.join("\n");
}

function formatDate(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("pt-BR", { dateStyle: "full", timeZone }).format(now);
}

function tag(name: string, content: string): string {
  return `<${name}>\n${content.trim()}\n</${name}>`;
}
