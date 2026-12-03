# Seleção autenticada da agenda e inventário do readset — 2026-12-02

Responsável: @data-engineer. Recorte da Story 1.2, AC9 ainda pendente. Nenhuma ativação de produção, chamada AWS ou envio.

## Mudança entregue

`inspectMainCheckpointV2IndexedHead` autentica a cadeia HMAC do journal, confronta a raiz registrada com o catálogo de raízes do gateway e repete journal/fence dentro da mesma transação. A evidência declara `checkpointRootVerified: true`, mas **`snapshotVerified: false` e `readSetVerified: false`**. Não atesta linhas físicas que não foram lidas.

O tick V2 usa essa evidência antes e depois de `observeHead`, compara posição/versão/commitment/snapshot e enumera candidatos pelo índice autenticado de intenções vencidas. A página prova completude do intervalo e correspondência de cada linha física à folha primária. O preparo compacto continua através do leitor fixo com recibo original, provas exatas e fence. Schemas anteriores ao catálogo compacto mantêm uma inspeção física completa antes de executar o baseline SQL legado.

V1, bootstrap, recovery, executor de gravação e inspeção posterior à confirmação mantêm o comportamento anterior. O tick produtivo continua `activation-closed`. A seleção não emite capacidade de envio nem interpreta uma raiz persistida como prova global dos dados físicos.

## Inventário dos custos e cobertura

| Etapa | Implementação | Situação neste recorte |
| --- | --- | --- |
| Tick antes de observar autoridade | `operational-main-coordinator-context-engine.mjs`, `executeOperationalScheduleTick` | Journal + catálogo + fence; sem rebuild físico V2 |
| Tick após await | Mesma função, nova transação e comparação do head | Journal + catálogo novamente; página de intenções e readset compacto independentes |
| Preparo sem compacto | `schedule-materialization-v2.mjs`, `baseline` / `inspectScheduleMaterializationBaseline` | Full audit preservado antes do SQL legado |
| Executor antes da reserva | `async-commit-executor-engine.mjs`, `run`, `verifyJournal` | Full rebuild mantido |
| Executor após reserva/observação | Mesma função, nova transação de escrita | Full rebuild mantido |
| Raiz após mutação | `finishMainCheckpointV2Mutation`, seguido de `deriveFreshnessJournalSnapshot` | Delta incremental seguido de full rebuild mantido |
| Contexto após confirmação | `executeMainOperation`, `updateHead(inspectFreshnessJournal(...))` | Full rebuild mantido |

O caminho de snapshot em `freshness-journal-verifier.mjs` chama `verifyMainCheckpointV2GatewayReadSet`; esta função reconstrói todas as linhas/índices com `rebuildInstalledMainCheckpointV2`. A remoção das duas inspeções no tick reduz trabalho repetido, mas deixa quatro reconstruções por operação de escrita, além das leituras HTTP e dos custos de prova/journal. Não satisfaz, por si só, AC9.

## Readsets ainda não portados para escrita

`stageValidatedScheduleBatch` lê stage/materialização/tentativa; prova ausência de tentativa por tenant+campaign e de jobs por tenant+campaign+mode; consulta purpose mapping; para cada membro consulta contato, epoch corrente e ausência de supressão; relê stage após escrever. Parte é redundante com o batch autenticado, porém cada decisão/recusa e cada efeito SQL ainda precisa de cobertura explícita.

`publishValidatedScheduleStage` relê header, faz alterações de marcador e atualiza `entities.data` por `json_set`. Triggers de staging, binding, consentimento, quota e materialização consultam joins/ausências/contadores. Retirar o full audit sem cobrir essas leituras permitiria usar dados físicos não autenticados. O contador autenticado não substitui a prova das demais dependências.

Mesmo o caminho compacto ainda chama `read.one('read_approvals_revision_v1', ...)` em `inspectCompactRevisionValidation`. A folha primária autentica a linha inteira de aprovação, incluindo seu payload monolítico. Assim, projetar conteúdo/settings reduziu acessos ao blob de campanha, mas ainda não eliminou todos os bytes proporcionais à audiência. Uma projeção de estado de aprovação precisa conservar os vínculos originais e atualizar invalidation/identidades sob todos os writers antes de substituir essa prova.

Próxima fatia proposta à arquitetura: somente `compact-start`, `compact-page` e `compact-activate`, cujos helpers executam SQL fixo. Completar provas de ausência do novo header/page (e posição seguinte); ligar a decisão privada a gateway, raiz, operação e scope; após a mutação emitir conclusão privada vinculada a raízes anterior/nova e delta consumido. Revalidar após await e conservar fallback para todas as demais operações. Uma flag pública ou cache de raiz não constitui esse contrato.

## Validação

- 22/22 testes finais Node 22.23.5: seleção indexada, journal-head e contexto V3, incluindo fallback legado, fluxo compacto e recuperação após confirmação incerta. Log `/tmp/posta-indexed-selection-final-tests.log`, duração 48760 ms, exit 0.
- Teste novo instrumenta `PRAGMA main.integrity_check(1)`: zero chamadas na seleção indexada; uma na inspeção completa; flags falsas de snapshot/readset preservadas.
- Rejeições funcionais: capability falsa/head-only, ausência de transação, fence revogado, árvore legitimamente alterada sem avanço correspondente do journal.
- Lint e typecheck finais passaram (`/tmp/posta-indexed-selection-lint.log`, `/tmp/posta-indexed-selection-typecheck-final.log`).
- O comando dirigido citou também um caminho JS de packager inexistente; o runner o ignorou. Portanto a contagem confirmada é somente 22. O teste de empacotamento real é Python, relatado separadamente quando concluído.
- Rodadas gerais anteriores 60741 e 61326 ficaram sem totais e perderam handle. São inconclusivas, não PASS; nenhuma usada como aceite deste recorte.

## Limites da medição

Harness `tests/bench/schedule-compact-http-workload.mjs 3 129`, Docker Node 22.23.5, sem rede. Autoridade e supervisor são fixtures; aplicação/coordenador compartilham processo e o gerador HTTP usa processo separado. As quatro sondas `implemented:false` medem responsividade de respostas fechadas, não comprovam login, descadastro, webhook ou controle funcionais. A sonda de inspeção também retornava 404 no baseline; não prova consulta de campanha válida. Sem 10k/15k, sem aceite de p95 produtivo.

Baseline diagnóstico imediatamente anterior (net delta): 129 contatos, 137787.206 ms total, máximo de heartbeat 22806.344 ms; sondas p95 perto de 22819 ms. A comparação usa mesmo harness/dataset, mas o checkout compartilhado evolui em preparação/provenance; é diagnóstico local, não ensaio de release imutável.

## Resultado local

Execução posterior concluída com exit 0, host sem outra suíte pesada (coordenado com dev). Fonte bruta: `scheduler-indexed-selection-http-20261202.jsonl`.

| Contatos | Tempo total ms | Heartbeat máximo ms | Reservas / head final | Resultado |
| --- | ---: | ---: | --- | --- |
| 3 | 13992.185 | 1208.082 | 5 / 5 | completo |
| 129 | 102471.974 | 19519.017 | 7 / 7 | completo |

Para 129, redução diagnóstica de **25,63% no total** e **14,41% na maior pausa** frente ao ensaio net delta. O p95 das sondas ficou entre 19546.521 e 19548.704 ms (oito amostras por sonda); schedule-inspection e unsubscribe responderam 404, session/feedback/queue-control 503. O heartbeat p95 de 5.7835 ms não representa latência de requisição: as pausas longas ficam fora desse percentil. AC9 permanece recusado, assim como qualquer alegação de capacidade para 10k/15k contatos.
