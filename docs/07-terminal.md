# Pelo terminal

> Os comandos do `neoterm`.

```sh
neoterm                          # interface
neoterm docs [tópico]            # documentação
neoterm init [--model <modelo>]  # prepara e testa
neoterm service on|off|status|restart
neoterm daemon                   # motor neste terminal
```

## Agentes

```sh
neoterm agents
neoterm agent new analista --folder ~/Documents/Caixa [--title …] [--role …] [--model …] [--effort high]
neoterm agent pause|resume analista
neoterm agent reset analista [--yes]
neoterm agent delete analista [--yes]
neoterm ask analista "quanto entrou hoje?"
neoterm history analista
neoterm compactions [analista]   # o que sobrou das suas mensagens a cada compactação
neoterm compactions --probe      # confere o resumo do Claude Code de verdade (umas 10 chamadas ao Haiku)
```

## Rotinas

```sh
neoterm routines [agente]
neoterm routine add analista --title resumo --cron "0 9 * * 1-5" --do "…" [--notify] [--group crm]
neoterm routine run|on|off|rm <id>
```

## Grupos

```sh
neoterm groups
neoterm group new crm --folder ~/Projects/crm --members a,b,c [--coordinator a] [--objective "…"]
neoterm group say crm "…"
```

## Contas do Claude

```sh
neoterm account list             # as contas, a em uso, o plano e o uso de cada uma
neoterm account add conta2       # entra com mais uma conta (o login abre no navegador)
neoterm account use conta2       # os próximos turnos rodam nela (principal: a de sempre)
neoterm account remove conta2    # sai do login dela e apaga a pasta dela
```

## Outros

```sh
neoterm attention                # o que precisa de você
```
