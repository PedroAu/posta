# Story 1.2.1 — composição candidata no contexto, sem seleção operacional

Data: 04/12/2026. Base: `6b7f417`. A função `executeOperationalPublicTokenLookupCandidateFixture` conecta o readset privado ao contexto main real **somente na fixture Linux de teste** (`NODE_ENV=test`, `POSTA_TEST_SLICE=1`, contexto marcado fixture, sem Lambda). `executeOperationalPublicTokenLookup`, `runOperationalDomainRequests` e a rota pública produtiva permanecem no caminho de auditoria integral. Esta entrega não seleciona fastpath, geração, schema nem envio.

## Composição e fronteiras

| Fronteira | Implementação candidata | Prova e limite |
| --- | --- | --- |
| Admissão | Usa `contexts.get(context)`, DB, anchor, gateway V2 original, verifier, client e `state.check` do contexto. Preserva `domainBusy`, modo normal e sessão supervisor FD6. Request inválido conserva 400. | Não aceita gateway, SQL, tenant ou prova vindos de HTTP. Entrada candidata é guardada para teste. |
| Primeira transação | Captura head indexado completo `(version,position,commitment,snapshot)` e prova target0018. O retorno `undefined` do source0017 aciona `inspectFreshnessJournal` integral na mesma transação, com comparação do head; V1 usa auditoria integral. | Erro de schema, índice, gateway ou prova target0018 falha 503; não vira fallback ou `found:false`. |
| Observação | Fecha a primeira transação, verifica FD6/fence e chama `observeHead` com os campos originais. UNKNOWN/ausência de confirmação define `recoveryRequired` e falha 503. | Nenhuma transação ou token de lote atravessa o await. |
| Segunda transação | Reconhece o mesmo head completo, reexecuta `finishOperationalUnsubscribeInspect` target0018 ou `inspectFreshnessJournal` integral no fallback. Confere head/fence final e fecha a transação. Prova one-shot é fechada em `finally`. | O readset original ainda não é selecionado pelo executor público. |
| Resultado | Retorna exclusivamente `{found:boolean}`; erros internos fixados como 503, sem texto de gateway, token ou PII. | FD7 da fixture é testado por canal/HTTP real, mas isso não é aprovação de produção. |

## Provas dirigidas

Comando: `docker run --rm --network none --pids-limit 64 --tmpfs /tmp:rw,nosuid,nodev -e NODE_ENV=test -e POSTA_TEST_SLICE=1 -v /private/tmp/posta-121-unsubscribe-context-20261204:/workspace:ro -v /Users/pedroaugusto/Documents/Pedro/Emails/node_modules:/workspace/node_modules:ro -w /workspace node:22.23.5-bookworm node --test tests/operational-unsubscribe-context-candidate.test.mjs`.

**8/8 PASS** em Linux/Node 22.23.5: target0018 ausência e lookup positivo via FD7 HTTP; source0017 fallback e auditoria integral novamente após `observeHead` (corrupção física inserida entre fases); FD6 revogado; UNKNOWN com segunda chamada bloqueada; schema target0018 divergente sem fallback; linha autenticada alterada entre fases com boolean inalterado; chamada concorrente durante observação; HTTP404/200/503 sem token/email no corpo. Não houve reserva, grant, ACK ou envio nessa composição de leitura. As provas SQL/NULL/multiplicidade e páginas 128/129 do módulo privado continuam em [relatório anterior](story-1-2-1-unsubscribe-readset-local-20261204.md).

Regressão Linux separada do caminho público original e `queue.result`: `node --test tests/operational-public-unsubscribe-read.test.mjs tests/queue-result-operational-0018.test.mjs` passou **7/7**, sem skips. O comando usou a mesma imagem/container e montagens acima, substituindo apenas a lista de testes.

Regressão SQL/readset e contraprovas independentes: `node --test tests/operational-unsubscribe-readset.test.mjs tests/architect-unsubscribe-readset-review.test.mjs` passou **12/12** no mesmo container Linux, sem skips. Inclui `NULL`, multiplicidade, 128/129, drift físico, schema e índice ausente.

O teste source0017 demonstra a auditoria da segunda fase por corrupção inserida somente após a primeira; o código chama `inspectFreshnessJournal` também na primeira. Não há contador independente de auditorias. A comparação dos quatro campos do head está no contexto, mas este conjunto não constrói um journal alternativo válido com o mesmo snapshot para contraprova separada. V1 segue no caminho integral original, sem nova fixture candidata V1. A seleção operacional, AC3/AC5 e AC9 aguardam revisão independente @architect/@data-engineer/@qa e os gates posteriores.

## Gates

| Comando | Resultado | Limite |
| --- | --- | --- |
| `npm run lint` | PASS, seis infos preexistentes, zero erros | análise estática |
| `npm run typecheck` | PASS | configuração TypeScript do projeto |
| `npm test` | PASS; 2.311 testes, 2.196 PASS, 115 skips, zero falhas | suíte macOS não exercita os vetores Linux novos |
| `npm run build` | PASS | build local |
| `git diff --check` | PASS | formatação do diff |

Nenhum Python foi alterado. Sem AWS, banco real de produção, ingresso, ACK, grant, envio ou push.
