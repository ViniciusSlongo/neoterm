# A interface

> A lateral, a conversa, os painéis e as telas.

## Lateral

| O quê | Como |
| --- | --- |
| Abrir agente ou grupo | `↑↓` e `enter` |
| Quem está trabalhando | `●` verde e spinner ao lado do nome |
| Mensagem nova | `•` depois do nome |
| Tem notas | `✎` depois do nome |
| Precisa de você | itens em amarelo; `enter` abre, `x` dispensa |
| Painel, revisões, integrações, config | `d`, `v`, `i`, `c` |

## Conversa

| O quê | Como |
| --- | --- |
| Enviar | `enter` |
| Nova linha | `shift+enter` |
| Inserir caminho de arquivo | `:path` (no fim da frase, insere ali) |
| Rolar | roda do mouse, `↑↓`, `pgup`/`pgdn` |
| Chamar agente (grupo) | `@nome` |

Mensagem enviada enquanto o agente trabalha entra na resposta em andamento: ele a lê no próximo
passo (depois da ação atual) e a considera. Até ele ler, ela aparece em **na fila**; depois, no ponto
da conversa em que ele leu.

## Notas

`ctrl+n` abre as notas do agente, ao lado da conversa.

| O quê | Como |
| --- | --- |
| Criar ou marcar tarefa | `ctrl+t` |
| Deixar aberta em todo agente | `ctrl+p` |
| Voltar à conversa | `ctrl+n` ou `tab` |
| Fechar | `esc` |

Salvam sozinhas em `~/.neoterm/agents/<nome>/notas.txt`. O agente não as vê.

## Telas

| Tela | Abre com | Mostra |
| --- | --- | --- |
| Painel | `d`, `:dashboard` | motor, máquina, plano, trabalho do dia, agentes |
| Revisões | `v`, `:reviews` | as revisões dos agentes; `enter` abre o detalhe |
| Integrações | `i`, `:mcp` | MCPs do Claude Code |
| Config | `c`, `:config` | cor da interface, modelo e esforço padrão, conta do Claude |
| Processos | `s`, `:processes` | memória e serviços do agente; `x` encerra |
| Rotinas | `r`, `:routines` | rotinas da conversa |
| Ajuda | `?`, `:help` | comandos e teclas |
| Arquivo | `:open` | o conteúdo em tela cheia, com as cores do código (tema Dark+) |

## Arquivos

`:open` abre a lista de arquivos da conversa. No topo ficam os que o agente leu ou mexeu; `enter`
abre em tela cheia, com números de linha e as cores do código. Se o arquivo mudar enquanto está
aberto, ele recarrega sozinho. `:open src/app.ts` abre direto.

## Formulários

| O quê | Como |
| --- | --- |
| Próximo campo | `tab` |
| Escolher pasta | `espaço`; `→` entra, `←` volta, `esc` fecha a lista |
| Salvar | `ctrl+s` |
| Excluir (na edição) | `ctrl+d` duas vezes |
| Cancelar | `esc` |
