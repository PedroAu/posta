# Story 1.2.1 — seleção efetiva candidata do lookup público

**Escopo:** worktree isolada `codex/posta-121-effective-selection-20261204`, base `9e3aa80` em 04/12/2026. Esta entrega muda o handler selecionado por `runOperationalDomainRequests` **somente no código local desta branch**. Não foi integrada, implantada ou habilitada no host. Story 1.2.1 permanece `Ready` apenas para implementação local; Stories 1.2/0.2 continuam `Draft`, AC3/AC5/AC9 sem aceite. Revisão independente @architect/@data-engineer/@qa é obrigatória antes de integrar esta seleção.

## Diff e limites

`executeOperationalPublicTokenLookup` agora chama a composição de duas fases autenticadas antes guardada na fixture. `runOperationalDomainRequests` mantém o nome, a serialização, o protocolo FD7 e o handler fixo para a operação exata `intake.unsubscribe.inspect`; o request não escolhe um callback. `processOperationalIngressStagingClosed` também chama diretamente essa função para diagnóstico de token recebido pelo ingress, mas continua retornando HTTP 503, `persistenceConfirmed:false`, `ack:false`, `deletePermitted:false` e `send:false` em todos os casos. O wrapper de fixture continua guardado para Linux/test/`POSTA_TEST_SLICE=1`, sem Lambda e com contexto fixture. A função operacional não depende dessa flag.

Com gateway V2 e schema business **target0018**, a prova local usa a projeção autenticada e seu reproof one-shot após `observeHead`. Com **source0017** exato, o marcador de fallback aciona auditorias integrais antes e depois da observação; V1 admitido conserva esse mesmo caminho integral. Outro schema V2, índice/prova/schema corrompido ou FD6 revogado retornam 503, sem fallback silencioso target0018. UNKNOWN/transporte marca `recoveryRequired` antes do fence, e a operação não responde `found:false` por erro. O resultado público permanece `{found:boolean}`; não há escrita de descadastro, reserva, grant, ACK, `DeleteMessage` ou envio.

Esta troca só pode ser considerada para release depois de revisar conjuntamente o diff, os oráculos e a origem/versão do host. A cópia P1 é V0 não qualificada. O recorte não mede latência nem fecha AC9 (relatório/controle/cleanup ainda fazem auditoria integral), não prova a topologia de produção ou prontidão de envio.

O teste de latência AC9 não foi executado porque uma suíte integral paralela de arquitetura usava o host; medições concorrentes não seriam uma baseline válida. A prova funcional usa apenas fixtures descartáveis.

## Oráculos históricos atualizados

| Arquivo | Expectativa histórica | Expectativa neste candidato |
| --- | --- | --- |
| `tests/architect-unsubscribe-fd7-selection-review.test.mjs` | Em target0018 com corrupção fora do readset, o wrapper de fixture respondia 200 e o operacional 503 por full audit. | Ambos respondem 200/`found:false` após seleção efetiva; o teste mantém handler injetado ignorado, observação autenticada, sequência e recusa de payload inválido. O relatório arquitetural anterior permanece histórico do commit `b6629a6`, não é veredito desta seleção. |
| `tests/qa-unsubscribe-fd7-selector-review.test.mjs` | O nome do teste atribuía o 200 operacional à auditoria integral. | O nome agora atribui o 200 ao handler selecionado; o wrapper de fixture ainda recusa `POSTA_TEST_SLICE=0`. O parecer QA anterior permanece histórico. |
| `tests/operational-public-unsubscribe-read.test.mjs` | A fixture HTTP usava um schema V2 intermediário fora dos dois pins desta Story e esperava 200 pela auditoria integral. | A fixture passa a usar target0018 pinado para conservar os oráculos de GET 200/404/503, POST 503/400 e corpo sem token/email. O schema V2 intermediário retorna 503 pelo contrato da Story e pelo novo teste dedicado. |
| `tests/architect-unsubscribe-context-review.test.mjs` | A contraprova V1 chamava o wrapper candidato de fixture. | A mesma contraprova V1 chama o handler operacional selecionado e mantém auditorias integrais antes/depois de `observeHead`, com corrupção não relacionada antes e depois. Os demais vetores históricos continuam no wrapper candidato. |
| `tests/helpers/operational-ingress-coordinator-child.mjs` | O ingress fechado testava um token válido em schema V2 intermediário pelo handler integral, embora sempre respondesse 503/`ack:false` ao receiver. | A fixture positiva passa a usar target0018 pinado para manter `verification:'valid'` no diagnóstico. Um negativo separado preserva V2 intermediário e comprova `verification:'unavailable'`, `ack:false`, HTTP 503 e nenhuma reserva, persistência ou envio. |

O novo `tests/operational-unsubscribe-effective-selection.test.mjs` testa o **entrypoint operacional** com o loop FD7 real em fixture Linux: target0018 ignora corrupção física fora do readset e não reserva; source0017 retorna 200 íntegro e 503 para corrupção após observe; target0018 retorna 503 para schema não pinado e para bytes de job alterados entre as fases; um schema V2 intermediário distinto de source0017/target0018 retorna 503 antes de `observeHead`; UNKNOWN retorna 503, marca latch e fecha o canal sem segunda observação; FD6 revogado retorna 503. São mutações adversariais em fixtures descartáveis, não escrita de aplicação admissível.

## Gates locais

Comandos de reprodução: `npm run lint`, `npm run typecheck`, `npm test`, `npm run build` e `git diff --check` na worktree; para o negativo do ingress, `python3 tests/linux/run-operational-ingress-coordinator.py` no runner Linux com FD32/33. Os testes dirigidos do handler usam `NODE_ENV=test POSTA_TEST_SLICE=1 node --test tests/operational-unsubscribe-effective-selection.test.mjs` no mesmo runner Linux. Os logs de execução ficam em `/tmp/posta-121-effective-*.log` nesta máquina.

| Gate | Resultado | Limite |
| --- | --- | --- |
| Linux focado inicial após atualizar expectativas históricas | 18/18 PASS | Testes de contexto, HTTP e isolamento FD7; sem host real. |
| Linux novo do handler efetivo | 7/7 PASS | Source0017, target0018, V2 intermediário, drift, UNKNOWN e FD6. |
| Linux combinado final | 43/43 PASS; SHA-256 do log `0a9aceee4e30df82c80fc09b74181649f0ffe3af67c6647c0751c155e40522c9` | Oito arquivos de teste: handler efetivo, contexto, HTTP, readset, QA/arquitetura FD7 e `queue.result`. |
| Linux ingress fechado | 7 casos PASS; SHA-256 do log `b34dacf0b54de155c668519a0d2f2af23f74d56c4e5a34abe6da8465a8f42aaa` | FD32/33, HTTP e RSA reais na fixture; target0018 válido é só diagnóstico, V2 intermediário é indisponível, ambos sem ACK/efeito. |
| `npm run lint` | PASS, seis infos sem erro | Código local. |
| `npm run typecheck` | PASS | Código local. |
| `npm run build` | PASS | Build local. |
| `npm test` | PASS, exit 0; rodapé final: 2.340 testes, 2.202 PASS, 138 SKIP, zero falhas; SHA-256 do log completo `3568afed0aae2d7398d89c42eef886cbd1482168d8dea833074920e520311643` | Executado após o negativo V2 do handler e antes do negativo adicional no helper Linux de ingress; esse helper foi executado depois, separadamente, com 7 casos PASS. A suíte macOS pula os casos Linux; não substitui Docker. |
| `git diff --check` | PASS | Sem whitespace inválido antes do commit. |

Nenhum arquivo Python foi alterado. Nenhuma AWS API, SQLite do host, deploy, push, envio, ACK ou agendamento real foi executado.

O hash `ae17ed1e…` e a contagem parcial de 2.083 PASS/131 SKIP anotados durante a execução eram de uma leitura intermediária do mesmo arquivo `/tmp/posta-121-effective-npm.log`, antes do rodapé. Não representam outra suíte concluída nem o gate final. O log final acima contém o rodapé e seu hash foi conferido depois de encerrado o processo `npm test`.

## File List

- `server/intake/operational-main-coordinator-context-engine.mjs`
- `tests/operational-unsubscribe-effective-selection.test.mjs`
- `tests/operational-public-unsubscribe-read.test.mjs`
- `tests/architect-unsubscribe-fd7-selection-review.test.mjs`
- `tests/qa-unsubscribe-fd7-selector-review.test.mjs`
- `tests/architect-unsubscribe-context-review.test.mjs`
- `tests/helpers/operational-ingress-coordinator-child.mjs`
- `docs/qa/story-1-2-1-effective-selection-candidate-20261204.md`
- `docs/stories/1.2.1.story.md`
