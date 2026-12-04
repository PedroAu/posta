# Story 1.2.1 — checkpoint local do readset de descadastro

Data: 04/12/2026. Escopo: implementação privada de `intake.unsubscribe.inspect` no target 0018. Nenhum caminho do executor público seleciona este módulo. A Story 1.2 permanece `Draft`, AC9 aberto, e a Story 1.2.1 continua aguardando integração e revisão independente.

## Implementação examinada

| Superfície | Evidência local | Limite |
| --- | --- | --- |
| Admissão | `checkpointBusinessCatalogueHashV2` admite somente target0018; source0017 retorna `undefined` ao caller histórico; outro hash e prova ausente falham 503. Os cinco índices fixos são exigidos no recibo de roots e o `indexCatalogHash` é comparado na reconstrução. | Ainda não há seleção pelo contexto; V1 continua no caminho integral existente. |
| Consulta | Projeção usa jobs por token, staged_jobs por job, staging/materializations por intent e schedule_audit por `(intent, cancel)`. Preserva LEFT JOIN, `NULL`, EXISTS/NOT EXISTS, modos, `item.count` e multiplicidade. | Tipos ou imagens não representáveis exatamente falham 503. |
| Intervalos | Cada busca começa sem cursor, usa páginas de até 128 e exige continuidade, roots, `cardinality`, contagens e terminal `rangeExhausted`; hash privado inclui as imagens canônicas. | O gateway original autentica as páginas; a prova não lê a view física para decidir. |
| Duas leituras | `proveOperationalUnsubscribeInspect` e `finishOperationalUnsubscribeInspect` usam prova WeakMap de uso único. O segundo passo reconstrói intervalos, compara transcrição, schema, catálogo, root, anchor, gateway, DB e request. | O executor ainda não chama as duas transações ao redor de `observeHead`; AC3 permanece aberto. |
| Efeitos | Dispatcher fixo e síncrono; nenhuma função de escrita, ACK, grant ou envio foi adicionada. O retorno de `finish` contém só `{found:boolean}`; token, PII e transcrição não são enviados a FD7/log. | A verificação por contexto/FD6 real e FD7 público ainda precisa ocorrer antes de selecionar runtime. |

## Provas dirigidas

Comando: `docker run --rm --network none --pids-limit 64 --tmpfs /tmp:rw,nosuid,nodev -e NODE_ENV=test -e POSTA_TEST_SLICE=1 -v /private/tmp/posta-121-unsubscribe-dev-20261204:/workspace:ro -v /Users/pedroaugusto/Documents/Pedro/Emails/node_modules:/workspace/node_modules:ro -w /workspace node:22.23.5-bookworm node --test tests/operational-unsubscribe-readset.test.mjs`.

Resultado: 8/8 testes passam em Linux. Uma fixture target0018 real prova ausência e token local com gateway/checkpoint V2 original e duas transações locais; revogação de fence, troca de request, root alterada entre fases e reuso inválido falham fechados. A falha de root vem do gateway e a tradução HTTP para 503 ainda depende da integração ao contexto. Uma fixture source0017 retorna o marcador de fallback. A projeção foi comparada com o `SELECT id,tenant,token FROM posta_visible_jobs WHERE token=? AND mode IN ('smtp','ses','ses-test') LIMIT 2` da SQL pinada: legado, tenant estrangeiro, modo não permitido, staged, materialização, cancelamento de intenção, cancelamento do controle de fila, `NULL`, binding duplicado e 129 candidatos ocultos. Uma imagem autenticada com `item.count=2` falha por ambiguidade. O leitor rejeita página terminal isolada, root de índice/primário/global divergente, cardinalidade errada e cursor repetido; aceita duas páginas de 128 + 1 itens. Token com surrogate inválido falha 503 antes de construir prefixo do índice.

Os testes locais não demonstram duas auditorias integrais do source0017 **via executor**, drift de head após `observeHead`, revogação FD6 em cada fronteira do contexto, nem regressão operacional FD7. Esses vetores exigem integração posterior e revisão @architect/@data-engineer/@qa. Em especial, **AC3 e AC5 não fecham** nesta entrega. Não há baseline representativa do AC9 nem ativação de envio/agendamento.

## Gates

| Comando | Resultado | Limite |
| --- | --- | --- |
| `npm run lint` | passou; seis infos preexistentes, zero erros | análise estática |
| `npm run typecheck` | passou | apenas conjunto TypeScript configurado |
| `npm test` | passou; 2.298 testes, 2.196 PASS, 102 skips, zero falhas | execução macOS; novos vetores Linux cobertos separadamente no Docker |
| `npm run build` | passou | empacotamento local |
| `git diff --check` | passou | formatação do diff |

Nenhum arquivo Python foi alterado. Não houve AWS, base real, ingresso, ACK, envio, grant ou push.
