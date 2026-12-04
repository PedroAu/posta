# Story 0.2 — inventário das fronteiras de ingresso e replay

**Base:** `main` `7407304`, 04/12/2026. Leitura local de código e artefatos; sem teste novo, AWS, host, banco operacional ou alteração de runtime. Este inventário não concede `2xx`, ACK, exclusão SQS, remoção de barreira, envio ou produção.

## Contratos existentes

| Fronteira | Estado observado | Fonte |
| --- | --- | --- |
| Entry do coordenador | Com `ingressConfigured`, abre o canal e chama somente `processOperationalIngressStagingClosed` no loop; V7/V8 não reconhecem ingresso. | `scripts/posta-intake-coordinator-context.mjs:137-145` |
| Verificação do stage | Consulta token no main/FD6 ou verifica SNS, descarta evidência e retorna sempre `httpStatus:503`, `persistenceConfirmed:false`, `ack:false`, `deletePermitted:false`, `send:false`. | `server/intake/operational-ingress-coordinator.mjs:9-33` |
| Spool e barreira local | O recovery cria uma linha `POSTA_INTERNAL_REPLAY_BARRIER_V1` e a remove após pass não colocado em quarentena; adoção de barreira preexistente só existe no caminho `fixtureResume`, condicionado a `NODE_ENV=test`. | `server/intake/private-async-spool.mjs:281-348` |
| Replay vinculado | `createAsyncRecoveryRunner` recusa `production`/Lambda; o wrapper `createBoundPrivateAsyncRecovery` também recusa produção. A variante de retomada da barreira é explicitamente fixture-only. | `server/intake/async-recovery-runner.mjs:10-20`; `server/intake/private-async-spool.mjs:605-628` |
| Corte e cobertura | Handoff e SourceCut exportam captura/comparação de fixture. Mesmo a comparação positiva conserva `sourceCoverageVerified:false`, `replayCoverageVerified:false`, `journalAuthenticated:false`, `containmentVerified:false` e `removalPermitted:false`. | `server/intake/operational-closed-intake-handoff.mjs:237-516`; `server/intake/fixture-source-cut-coverage.mjs:151-228` |
| Composição fechada | O contrato público mantém `admission`, `httpAcknowledgementPermitted`, `ack`, `deletePermitted`, `send` e `productionReady` falsos. | `server/intake/closed-durable-intake-composition.mjs:15-36` |

As [contraprovas de cobertura](spool-barrier-source-coverage-gap-20261203.md) e a [revisão independente do comparador](fixture-source-cut-independent-20261203.md) já registram que igualdade de dados declarados não autentica a origem, o conjunto completo, os journals, a contenção ou o instante final de admissão. A [Story 0.2](../stories/0.2.story.md) AC5 exige commit verificável mais barreira antes de `2xx`; AC8 exige a fronteira serializada com fencing; AC9 exige spool drenado, quarentena resolvida e chamadas em voo reconciliadas. Nenhum desses ACs é concluído por este inventário.

## Decisão arquitetural necessária antes do próximo código

Definir a origem autenticada e o emissor do corte durável após cessar admissões, os dados físicos e heads/journals que vinculam a prova de cobertura ao replay efetivo, o lock/fence que permanece válido entre essa prova e uma remoção **exata** da linha de barreira, e a reconciliação de resposta perdida. Precisar qual capability/FD existente pode carregar essa prova sem conceder ao receptor ou ao coordenador poder de forjar autoridade, e quais gates permanecem falsos até a contenção no host. A decisão precisa considerar que main e spool são bancos SQLite WAL separados, sem transação atômica conjunta.

Este documento só localiza a fronteira de implementação. Não escolhe issuer, FD, esquema, política de retenção, chave, timeout ou operação de remoção por inferência; a revisão @architect/@data-engineer e os gates da Story 0.2 permanecem abertos.
