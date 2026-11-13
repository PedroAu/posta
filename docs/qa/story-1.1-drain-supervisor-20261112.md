# Story 1.1 — drenagem e supervisão, 12/11/2026

## Resultado e escopo

Implementadas duas pré-condições da composição operacional: encerramento aguardável do mediador e parada do receptor pelo systemd após morte do coordenador. Não houve implantação na AWS, envio, recebimento ou exclusão de mensagens reais. Story: InProgress; corte não liberado.

## Autoridade e runtime

- `server/intake/inspected-dynamo-authority.mjs` e `dlq-mediator-authority.mjs` acompanham as promessas SDK realmente despachadas. Fechar durante uma chamada mantém incerteza, recusa nova chamada e aguarda a promessa mesmo se o prazo local já venceu.
- `mediator-composition-candidate.mjs` e `dlq-mediator-composition.mjs` propagam `status` e `closeAndWait`.
- `mediator-runtime.mjs` fecha a admissão imediatamente e destrói o SDK somente após a drenagem. Uma resposta tardia após fechamento resulta em 503. Falha de drenagem é observável; uma promessa que não termina mantém o encerramento pendente.
- Testes sintéticos cobrem fechamento durante inspeção e mutação, timeout anterior e resposta tardia, nas duas autoridades e nos dois runtimes. Não comprovam cancelamento remoto. Os bloqueios de produção/Lambda continuam necessários.

SHA-256 dos módulos finais:

| Arquivo | SHA-256 |
| --- | --- |
| inspected-dynamo-authority.mjs | `11ca10a26fc8050b30ed14e9521aa84fefbbd27495943e7df4db609862e37723` |
| dlq-mediator-authority.mjs | `8c62906a0a811d46d864e26348957e3eaaaa1d73793a8fa7e4bf34eaa6856dab` |
| mediator-runtime.mjs | `7deb1f832caea30b83d4993f71e424f888f1273d9b24066d1aa2ed54bab9e486` |

## Supervisor

O drop-in `infra/aws/cutover/intake/posta-coordinator.service.d/90-stop-intake.conf` define `Restart=no` e um `ExecStopPost` fixo e privilegiado que solicita ao systemd a parada do receptor e do socket. O receptor usa prazo de parada de dez segundos e encerramento do grupo de processos. Não foi adicionado `BindsTo`: sua propagação de início poderia reabrir o coordenador por ativação do receptor.

Na VM descartável Debian com systemd 252, `tests/linux/verify-intake-supervisor-stop.py` suspendeu o receptor com SIGSTOP e encerrou o coordenador com SIGKILL. O ensaio aguardou o desaparecimento do PID e a desativação do socket; não tratou a simples aceitação do comando como parada concluída. Também passaram `verify-intake-loss.py` e `verify-intake-readiness.py`. Os cinco arquivos testados corresponderam aos hashes locais. Arquivos temporários e drop-in de teste foram removidos, o systemd recarregado e a VM desligada. A unidade candidata do receptor permanece no disco da VM descartável, sem execução.

Hash do drop-in: `af9e257f5430a31beb612c462a5796315afaece7a4bcda56d61f865d3d195acb`.

Limites: não foram ensaiados término normal do coordenador, coordenador suspenso sem terminar, falha do systemd/kernel, escritores alternativos, descritores de banco antigos ou credenciais/conexões SES. O comando privilegiado faz parte da fronteira confiável e deve ser instalado apenas junto à unidade revisada. Ainda não existe unidade operacional completa do coordenador.

## Verificação final

- `npm test`: 975 aprovados, zero falhas.
- `npm run test:python`: 67 aprovados.
- `npm run lint`: código 0, quatro informações preexistentes.
- `npm run typecheck` e `npm run build`: código 0.
- Revisão arquitetural independente: sem achado bloqueante no escopo de drenagem e parada do receptor; não constitui gate de produção.

## Pré-condições restantes do corte

1. Composição privada única do coordenador, com arquivos, journal, recuperação, mediador e ingressos sob o mesmo ciclo.
2. Garantia contínua durante commits SQLite e início/encerramento de chamadas SES, com processos e credenciais anteriores impedidos de contornar o protocolo.
3. Pins atuais sob administração independente e mediador Lambda/gateway/roles verificados com identidade efetiva na AWS.
4. Recibo HTTP durável e exclusão SQS somente após persistência, autoridade e reconciliação comprovadas.
5. Backup recente restaurado isoladamente e recuperação integrada de intenções, supressões, jobs e resultados externos desconhecidos.

Consultar ADR-014, ADR-015, ADR-018 e os critérios funcionais da Story 1.1 antes de qualquer liberação.
