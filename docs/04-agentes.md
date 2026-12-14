# Agentes

> Criar, editar, esforço, memória, consultas entre agentes e processos.

## Criar e editar

| O quê | Como |
| --- | --- |
| Criar | `n` na lateral |
| Editar título, função, pastas, modelo, esforço | `e` na lateral ou `:edit` |
| Excluir | na edição, `ctrl+d` duas vezes (vai para `~/.neoterm/trash`) |
| Recomeçar do zero | `neoterm agent reset <nome>` |
| Pausar rotinas e retornos | `p` na lateral ou `:pause` |

Cada agente é uma pasta em `~/.neoterm/agents/<nome>/`:

| Arquivo | O que é |
| --- | --- |
| `AGENT.md` | título, função, pastas, modelo, esforço |
| `MEMORY.md` | o que ele lembra entre conversas |
| `notas.txt` | suas notas (`ctrl+n`) |

```markdown
---
name: analista
title: Acompanhamento financeiro
model: claude-opus-5-5
effort: high
folders:
  - "/Users/voce/Documents/Caixa"
---

Acompanha o fluxo de caixa a partir dos extratos.
```

Editou o `AGENT.md`, vale na próxima resposta.

## Pastas

O agente trabalha nas pastas escolhidas e roda na primeira.

## Esforço

Quanto o agente raciocina antes de responder: baixo (`low`), médio (`medium`), alto (`high`), muito
alto (`xhigh`) ou máximo (`max`).

| Onde | Como |
| --- | --- |
| Formulário | campo **Esforço**, `←→` |
| Conversa | `:effort high` (`:effort` mostra o atual) |
| Terminal | `neoterm agent new … --effort high` |
| Config (`c`) | **Esforço padrão dos agentes**, `←→`: vale para os agentes sem esforço no `AGENT.md` |

Sem esforço no agente nem na config ("padrão" nos dois), vale o padrão do Claude Code.

## Contexto

Quando a conversa chega a 367 mil tokens, o agente compacta o contexto sozinho: guarda um resumo e
segue. A conversa mostra um aviso, e o histórico na tela continua inteiro. A janela do modelo é de 1
milhão de tokens, mas a compactação vem antes: uma conversa maior custa mais a cada turno, e o modelo
presta menos atenção ao que fica no meio dela. Um modelo de janela menor que 400 mil compacta 33 mil
tokens antes do fim dela.

A partir da metade, o cabeçalho mostra o contexto em uso: 100% é o ponto de compactação.

As variáveis do Claude Code que mudam a compactação (`CLAUDE_CODE_AUTO_COMPACT_WINDOW`,
`CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`, `DISABLE_AUTO_COMPACT` e `DISABLE_COMPACT`) não chegam aos
agentes, mesmo que estejam no ambiente do motor.

O resumo perde detalhes, mais a cada compactação. Por isso, depois de compactar, o agente recebe de
novo, palavra por palavra, tudo o que você escreveu na conversa até ali. Cabem 60 mil caracteres:
uma mensagem com mais de 4 mil entra cortada, e passando do total as mais antigas ficam de fora.

O neoterm também diz ao resumo o que guardar: um bloco "Estado para continuar", com as decisões e
os motivos, as perguntas que o agente fez a você (com a numeração), os compromissos, o estado da
tarefa (expectativa, revisão, commit) e os arquivos alterados. E pede que, a cada compactação, o
resumo novo copie esse bloco do anterior e o atualize. O pedido vai por um hook PreCompact do Claude
Code, que entra no pedido de resumo; os hooks PreCompact da pasta do projeto continuam valendo.

O que o resumo cortou continua no neoterm. O agente procura nas mensagens antigas da conversa com
`search_history`: o que você disse, o que ele respondeu e os avisos, palavra por palavra. A busca
fica na conversa em que ele está (num grupo, no grupo). É assim que ele lê inteira uma mensagem que
entrou cortada no bloco, ou uma das mais antigas, que ficaram de fora.

Para medir o que sobra, `neoterm compactions [agente]` lista as compactações da sessão de cada
conversa. Para cada uma, mostra quantas das suas mensagens até ali o resumo cita e quantas o agente
tem contando o bloco. Uma mensagem conta como citada quando os 40 primeiros caracteres dela estão
no resumo; as com menos de 20 caracteres ("ok", "sim") ficam fora da conta.
`neoterm compactions --probe` faz uma conversa curta com o Claude Code de verdade, compacta duas vezes e
confere o "Estado para continuar" nos dois resumos. Serve para ver se uma versão nova do Claude Code
ainda segue as instruções.

## Memória

O agente guarda fatos com `remember` e tira com `forget`, no `MEMORY.md`. Peça na conversa:
"lembra que o fechamento é dia 30".

Regra que você der para valer daqui para frente ("sempre…", "nunca…", "a partir de agora…") ele
guarda na hora, sem você pedir. A memória vale em todas as conversas e rotinas dele, e não se perde
quando a conversa compacta. No primeiro turno depois de uma compactação, o neoterm também pede que
ele guarde as regras antigas que voltaram, se ainda não estiverem na memória.

## Consultar outro agente

Peça na conversa: "pergunta ao dev onde está a planilha". O agente consulta o outro com
`ask_agent` e responde com o que ele disse. A troca fica na conversa do consultado. Se o outro
estiver ocupado ou pausado, a pergunta entra na fila dele e vai quando ele ficar livre ou voltar. Se
ela não sair da fila em 24 h, volta para quem perguntou. Se o outro estiver ocupado ou demorar, a
resposta chega depois, na conversa de quem perguntou, e ele continua de onde parou.

## Expectativa das tarefas

Antes de uma tarefa que vai terminar em commit, o agente registra a expectativa dela com
`register_expectation` e recebe um número ("expectativa 7"). Cada versão fica guardada. Para mudar,
ele grava uma versão nova com `revise_expectation`, dizendo o que mudou, por quê e quem pediu.
`get_expectation` mostra o texto e o histórico.

Depois de implementar e testar, o agente pede a revisão do commit com `request_review`. O revisor
trabalha numa sessão própria, na pasta do projeto, com a skill hw:revisao, o modelo padrão e
esforço médio (o esforço padrão dos agentes não vale para ele). O veredito chega na conversa do
agente, que continua dali. Cada nova rodada segue na mesma sessão do revisor. No máximo
duas revisões rodam ao mesmo tempo. Um turno do revisor tem no máximo 2 h: passou disso, ele é
encerrado e a rodada falha (a falha chega ao agente, que pode pedir de novo). Parado por 20 min, sem
nenhum passo, ele também é encerrado. O que o revisor deixar rodando (um teste, um servidor) é
encerrado quando a rodada termina, e fica registrado no log do motor.

O turno do revisor acaba quando ele responde, e o prompt dele diz isso. Uma verificação longa, como
uma suíte de meia hora, ele roda em segundo plano e espera no mesmo turno, em chamadas de até 10 min,
antes de responder. Um resultado que ficasse para depois se perderia, porque o que fica em segundo
plano termina com a sessão. A verificação que não cabe no turno fica como não verificável no
veredito, com o motivo.

Na terceira rodada seguida sem aprovação (com mudanças ou com falha), a decisão é sua: a revisão
aparece em **precisa de você**, e o agente é avisado para não pedir outra rodada antes de você
decidir. A contagem recomeça depois de uma rodada aprovada, e a aprovada fecha o item.
`get_expectation` mostra as rodadas e o commit aprovado.

A tela **revisões** (`v` na lateral, ou `:reviews`) lista todas as revisões: agente, projeto,
título, rodada, estado e hora. `enter` abre o detalhe: a expectativa item por item, com o resultado e
a evidência do último veredito, as rodadas e os achados abertos.

Cada achado de um veredito vira um registro, pelo id que o revisor deu (A1, A2…): o mesmo achado em
várias rodadas é um registro só. Ele fica aberto enquanto está no veredito, resolvido quando o
revisor o dá como resolvido, ou não repetido quando some do veredito seguinte. Os agentes consultam
com `list_findings`, por projeto, ângulo, nível, autor e período.

### Checagem do projeto antes do revisor

Um projeto pode declarar um comando de checagem, como a suíte de testes inteira, no arquivo
`.neoterm/review-check.sh`, versionado no repositório. Com ele, o `request_review` roda o comando
antes de abrir a rodada do revisor. Assim a suíte vermelha volta para o agente na hora, sem gastar
uma rodada.

- O comando é o do commit base do pedido, e não o do commit revisado: um commit não muda a própria
  checagem. Sem o arquivo na base, ou com ele em branco, nada muda.
- Roda numa worktree temporária no commit pedido, na raiz do repositório. A pasta do agente não muda.
- Roda pelo zsh de login (com o PATH do seu perfil), e o shebang do arquivo vale. Sem shebang, roda
  no sh.
- O teto é de 60 min. No máximo 2 checagens rodam ao mesmo tempo, fora do teto dos revisores, e a
  checagem não gasta o plano.
- A saída inteira fica em `~/.neoterm/checks/<n>.log`.
- No fim, o neoterm encerra tudo o que o comando deixou rodando e remove a worktree.

| Desfecho | O que acontece |
| --- | --- |
| Saída 0 | A rodada entra na fila do revisor. O pedido a ele leva o comando, a duração, o fim da saída e o log, para ele não rodar tudo de novo. |
| Outra saída, ou passou de 60 min | A rodada não abre e não conta nas rodadas sem aprovação. O agente recebe o fim da saída e o caminho do log, e é acordado. A recusa vira um achado `bloqueia` da regra `hw.testes.suite` no `list_findings`, resolvido quando uma checagem passar. |
| O neoterm não conseguiu rodar | O agente recebe o erro, e a rodada não abre. Não vira achado. |

Como escrever o comando:

- Saia com o código da suíte: `exit 0` só quando tudo passou.
- Use caminhos a partir da raiz do repositório. O arquivo roda de uma cópia em `~/.neoterm/checks`,
  então não dependa do caminho dele (`$0`).
- Contêiner, rode sem `-d`, com `--rm` e `--init`, e com nome e porta próprios. Sem `-d`, o
  contêiner fica preso ao comando: recebe o SIGTERM do encerramento e é removido. Sem `--init`, um
  processo que não trata o SIGTERM (um `sleep`, por exemplo) continua rodando, órfão, mesmo depois
  que o neoterm força o encerramento. Com nome e porta próprios, duas checagens não se atrapalham.
  Ao encerrar, o neoterm manda SIGTERM e espera 10 s antes de forçar.
- Nunca use produção nem credencial real: a checagem roda sem ninguém olhando.
- Um `git push` de dentro da checagem não sobe nada.

```sh
#!/bin/bash
set -euo pipefail
npm ci --silent
npm test
```

Num restart do motor, a checagem em andamento recomeça do zero, até 3 vezes. A tela de revisões
mostra a checagem na fila, rodando ou recusada, e o detalhe tem a seção CHECAGENS. O
`get_expectation` lista as checagens junto com as rodadas.

## Trava de push

O git dos agentes só sobe o commit aprovado numa revisão do neoterm. Vale o veredito mais recente do
commit: aprovado e depois com mudanças não sobe. O push de um commit sem aprovação é recusado, e a
mensagem diz ao agente o que fazer. O seu push manual passa.

- Vale para todo processo que o motor abre para um agente, e para o que ele rodar. A trava vai no
  ambiente do processo (um hook pre-push pela configuração do git); nada é gravado nos repositórios,
  e os hooks deles continuam rodando.
- Apagar um ramo remoto passa; uma tag vale pelo commit em que aponta.
- Com o motor fora do ar, nada sobe: sem confirmar a aprovação, a trava recusa.
- Precisa de um git que rode hooks pela configuração (`hook.<nome>.event`). Se o git da máquina não
  rodar, o motor avisa em **precisa de você** ao ligar.
- É contra engano, não contra quem quer burlar: `git push --no-verify` passa por cima.

## Contas do Claude

Os agentes rodam com o login do Claude Code. Quando o plano de uma conta acaba, o neoterm troca
para outra, e tudo continua: cada agente segue a mesma conversa, com a mesma memória, as mesmas
skills e o mesmo histórico. Trocar muda só a conta que paga os turnos.

| O quê | Como |
| --- | --- |
| Entrar com mais uma conta | `n` na linha **Conta do Claude** da config (`c`), ou `neoterm account add conta2` num terminal: o login abre no navegador |
| Trocar | `neoterm account use conta2`, ou `←→` na linha **Conta do Claude** da config (`c`) |
| Voltar para a de sempre | `neoterm account use principal` |
| Ver o uso de cada conta | `neoterm account list` |
| Sair de uma conta | `neoterm account remove conta2` |

- A troca é sozinha: quando a conta em uso chega ao limite, o neoterm passa para a próxima da lista
  que tem login e espaço, e deixa uma linha no log do motor. Ele fica nela até ela acabar. Se todas
  estiverem no limite, o trabalho espera, e o neoterm troca em até 30 s depois que uma renovar. A
  conta que você escolhe à mão vale até chegar ao limite.
- A troca vale para todo turno que começa depois: conversas, grupos, rotinas, retornos, consultas
  entre agentes e o revisor. O turno que já roda termina na conta em que começou.
- O que tinha parado no limite do plano roda de novo logo depois da troca, na conta nova. Um turno
  que ainda rodava na conta antiga e bate no limite depois da troca também roda de novo logo, na
  nova.
- Ao entrar com uma conta, use a outra conta no navegador (se ele estiver na principal, troque nele
  ou use uma janela anônima). Se a conta que entrou já estiver no neoterm, o login dela é desfeito e
  o neoterm avisa: a mesma conta não dá mais espaço.
- Com mais de uma conta, o rodapé mostra a conta em uso e o plano dela.
- O primeiro turno de cada agente depois da troca gasta mais: o cache do Claude é por conta.
- Cada conta extra é uma pasta do Claude Code em `~/.neoterm/accounts/<nome>/`, com o login dela no
  Keychain. As conversas ficam numa pasta só, a da conta principal (`~/.claude/projects`). O neoterm
  não guarda senha nem token.

## Subagentes

Quando o agente divide o trabalho em subagentes (a ferramenta Agent do Claude Code), cada um aparece
numa linha da resposta, com o andamento: quantas ações fez, a última, e ✓ ao terminar. O cabeçalho
mostra quantos estão rodando.

Os de segundo plano continuam depois que o agente responde; quando terminam, ele responde de novo
com o resultado. Dá para seguir conversando enquanto isso.

Um subagente de uma resposta anterior que o agente retoma (SendMessage) também segue até o fim: a
resposta só se encerra quando ele termina.

## Skills do time

Os agentes podem receber as skills de um repositório git do time: um plugin do Claude Code, com o
`MODO.md` na raiz. Diga onde ele está em `~/.neoterm/config.json`:

```json
{ "skills": "/Users/voce/Projects/agent-skills" }
```

- Vale o que está commitado na `main`. Outra branch ou um arquivo não commitado não chega a ninguém.
- Todo turno, de todo agente, recebe o plugin (`--plugin-dir`) e o `MODO.md` no prompt, como
  `<team_mode>`. A conversa e o AGENT.md vêm antes dele.
- Um commit novo na `main` vale a partir do próximo turno. As versões ficam em
  `~/.neoterm/skills/<commit>/`.
- Sem a configuração, ou sem a branch `main`, os agentes seguem sem as skills.

## Processos

| O quê | Como |
| --- | --- |
| Ver memória e serviços | cabeçalho da conversa, ou `:processes` |
| Encerrar um | `x` na tela de processos |
| Encerrar todos | `X` |

Agente parado há 30 minutos com serviços rodando aparece em **precisa de você**.

## Integrações

`i` na lateral mostra os MCPs do Claude Code e o status de cada um. Para conectar ou
autenticar, use `/mcp` no Claude Code.

Os agentes usam o **Linear** da conta do Claude em uso: leem, criam e editam. Algumas
coisas ficam bloqueadas:

- apagar;
- mesclar, aprovar ou comentar código em revisão;
- mudar quem tem acesso;
- marcar as notificações da sua caixa de entrada.

As outras integrações ficam fora dos agentes. Isso inclui os servidores do `.mcp.json` da pasta do
agente ou de uma pasta acima dela, mesmo um com o endereço do Linear: o Linear dos agentes é só o da
conta. A exceção é uma pasta que libere outros conectores da conta no próprio `.claude/settings.json`
(`allowedMcpServers`): essa lista se soma à do neoterm. Na tela de integrações, o Linear aparece
marcado com `◆ agentes`.

O conector é de cada conta do Claude. Numa conta adicionada com `neoterm account add`, autentique o
Linear nela também:

```sh
CLAUDE_CONFIG_DIR=~/.neoterm/accounts/<nome> claude mcp login "claude.ai Linear"
```

Sem isso, os agentes ficam sem o Linear enquanto o neoterm estiver nessa conta.
