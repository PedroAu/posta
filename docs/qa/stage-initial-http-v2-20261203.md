# Comparação HTTP V2 com controles reais — 03/12/2026

A correção do classificador foi validada por quatro testes próprios e um teste QA de HTTP real com corpo interrompido (5/5 Node22). `retryAttempt` descreve uma nova tentativa do mesmo UUID; `priorHttpSuccessObserved` exige resposta anterior HTTP200 com corpo completamente lido. Nenhum campo infere commit durável a partir de timeout/503. QA initial/harness encerrou com18 casos PASS e17 hashes estáveis; ver `stage-initial-independent-20261203.md`.

## Resultado

| Destinatários | Initial integral (controle) | Initial com prova | Variação total | Maior pausa controle → prova |
| --- | ---: | ---: | ---: | ---: |
| 3 | 30.571s | 30.250s | -1.05% | 5.627s → 5.562s |
| 129 | 214.460s | 207.645s | -3.18% | 33.501s → 34.086s |

Ambos os cenários concluíram nos dois modos, sem erro fatal ou timeout do cenário. Em3 destinatários, head9 corresponde a cinco commits do agendador e quatro de controles/limpeza; em129, head11 corresponde a sete mais quatro. Esses contadores vêm das confirmações observadas pela fixture de autoridade, não de efeitos externos de envio.

Em3 destinatários, sessão, relatório e os três POSTs responderam200 em todas as cinco amostras por rota. Em129, cada rota teve somente três amostras. Nos dois modos, relatório/pause/resume tiveram uma resposta200 e duas falhas no limite de60 segundos; cancel teve duas respostas200 e uma falha. Sessão teve duas respostas200 e uma falha. Os p95 das sondas com falha são os máximos censurados pelo deadline, não percentis representativos de uma distribuição de produção. O heartbeat teve14 amostras no controle e15 no after; seu p95 também coincide com o máximo. **AC9 não atendido: o ganho total observado de3,18% não resolve bloqueios, e a maior pausa piorou.** Uma rodada por modo não sustenta melhoria estatística.

## Método e limites

Execução serial em Node22.23.5/Linux arm64 via Docker, rede none,128 pids e3GiB. Snapshot readonly de1294 arquivos, hashes conferidos depois da cópia; dependências locais montadas readonly. O controle usa overlay temporário no executor que conserva auditoria integral apenas no step initial. Writer/modelo/schema, demais fases e entradas de negócio são iguais. Comando nos dois modos: `node tests/bench/schedule-compact-http-workload.mjs --reviewed-initial-0017 3 129`. Handles29980/15855 terminaram exit0 e o host foi liberado à infraestrutura. Não houve ensaio pesado concorrente coordenado; pequenos testes da infraestrutura terminaram no início da janela. Isso não equivale a isolamento total de hardware/processos do host.

Sondas fazem GET do relatório real e POST pause/resume/cancel em três campanhas sintéticas separadas da audiência, `sendMode=local`, zero jobs, já nos estados solicitados. São operações reais HTTP→FD7→executor com respostas/retries e limpeza, sem envio. As entradas da campanha agendada permanecem distintas. Sondas são um grupo de requisições concorrentes, seguido de1s; não é taxa fixa de chegada e existem apenas três grupos em129. Elapsed inclui preparação; UUIDs e timestamps são novos por execução. O driver está em processo separado, aplicação/coordenador compartilham processo, autoridade e supervisor são fixtures.

Inspeção usa intenção inexistente404; descadastro usa token inexistente404; feedback usa corpo vazio/canal não configurado503. Esses três caminhos não provam descadastro válido nem SNS válido. As marcações `implemented` são descritivas do driver, não evidência de disponibilidade. Os resultadosV1 antigos, com rota de fila incorreta, continuam preservados separadamente e não foram substituídos.

A revisão histórica ainda é autenticada fisicamente como linha completa; batch/publicação0017 conservam fallback integral quando não reconhecidos por seus pins específicos. Esta medição não atribui causalmente todo o custo a um único componente. A próxima mudança de projeção autenticada depende do contrato arquitetural e de migração, backfill/auditoria, prova de completude e compatibilidade dos consumidores; nenhum schema foi alterado neste recorte.

## Evidências e gates

Raw: `stage-initial-http-v2-{control,after}-20261203.{jsonl,stderr}`. Resumo: `stage-initial-http-v2-20261203.json`. Pins: `stage-initial-http-v2-20261203-{source-hashes,control-manifest}.json` e `stage-initial-http-v2-20261203.sha256`.

Correção do harness: lint/typecheck PASS, quatro testes próprios Node22 e um independente QA PASS; relatório QA registra18 casos totais initial/harness. Nenhuma mudança produtiva nesta correção/medição, nem AWS/envio. A suíte npmtest geral convergida continua coordenada pelo parent e não é declarada concluída por este benchmark. Nenhum processo deste recorte permanece ativo.
