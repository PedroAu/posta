# Medição local de custo residual da fila — 03/12/2026

Story 1.2, AC9. Ensaio sintético Linux/Node 22.23.5 em Docker sem rede, usando HTTP e FD7, supervisor e autoridade de fixture. A campanha é local; não houve provedor, envio ou AWS. O fixture contém um contato real de teste e amplia apenas o campo editorial `audienceEmails`: os números de audiência abaixo medem tamanho da resposta, não throughput de jobs ou público validado.

| Entradas no campo editorial | Primeiro controle HTTP | Replay do mesmo UUID | Relatório HTTP | Bytes da resposta de controle |
| --- | ---: | ---: | ---: | ---: |
| 1 | 2.426 ms | 2.171 ms | 295 ms | 443 |
| 1.000 | 18.917 ms | 17.021 ms | 279 ms | 28.307 |

Uma alteração candidata evitou a segunda reconstrução JSON após a segunda prova, conservando as leituras, mas não mostrou ganho consistente em uma medição: 1.000 entradas, 17.695 ms inicial e 17.116 ms replay; relatório 298 ms. Foi descartada. Os números são amostras únicas, não percentis, e refletem ambiente local compartilhado; não demonstram AC9.

O resultado HTTP é buscado em blocos de até 2.048 bytes, com reconstrução e duas provas autenticadas por bloco. A comparação mostra forte aumento de latência para resposta maior, mas não atribui tempo entre reconstrução, provas de índice, cópias e observação da autoridade. O relatório nesta fixture tem zero jobs; não mede custo em fila grande. Experimento posterior: instrumentar separadamente, sem alterar decisões nem autorização, tempo de reconstrução, provas, observação e número de blocos, com jobs representativos para relatório, amostras repetidas e sondas concorrentes. Qualquer proposta deve manter revogação, fence, integridade, histórico e falha fechada.

A tentativa com 15.000 entradas foi interrompida após mais de três minutos sem emitir a primeira medição. O intervalo inclui preparação da fixture; não se infere uma latência HTTP. O log parcial e os logs das duas rodadas concluídas são `queue-ac9-15000-interrupted.log`, `queue-ac9-baseline.log` e `queue-ac9-candidate.log` nesta pasta. A inicialização de Docker Desktop reativou containers preexistentes configurados para reinício automático; nenhum deles foi alterado ou parado pelo ensaio. O container de benchmark foi descartado.

Arquivos da medição: `tests/benchmark-queue-residual.benchmark.mjs`, opção sintética `benchmarkAudience` em `tests/helpers/operational-main-v3-fixture.mjs` e este relatório. O benchmark roda explicitamente com `node --test tests/benchmark-queue-residual.benchmark.mjs` em container Linux isolado, sem rede, com UID 0 exigido pelo materializer da fixture. Ele não integra o glob de `npm test` em nenhum sistema. A execução com UID 1000 falha antes da medição; a execução QA com Node 22 e UID 0 passou (1/1). Nenhum código produtivo foi alterado; checklist da story permanece aberto.

Verificações: `npm run lint` passou no host com seis informações existentes; `npm run typecheck` passou no container Linux. A suíte geral `npm test` não foi repetida nesta worktree: sua execução está sendo coordenada na raiz. O benchmark HTTP concluído passou nas duas rodadas; o ensaio interrompido não é teste aprovado.
