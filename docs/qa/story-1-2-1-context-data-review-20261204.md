# Story 1.2.1 — revisão @data-engineer da composição candidata

Revisão independente do checkpoint `fca1395` em `/private/tmp/posta-121-unsubscribe-context-20261204`, base `6b7f417`, contra o [contrato fechado](../architecture/ac9-unsubscribe-inspect-readset-v1-20261204.md), a [Story 1.2.1](../stories/1.2.1.story.md), o helper privado `f3c52be` e o SQL pinado da view. Este relatório é só leitura; o commit @dev não foi integrado nesta worktree.

## Pareceres separados

- **GO de dados para integrar o candidato como função de fixture Linux não selecionada**, sujeito à revisão @architect/@qa e aos gates do checkout combinado. A nova exportação exige Linux, `NODE_ENV=test`, `POSTA_TEST_SLICE=1`, contexto marcado `fixture` e ausência de Lambda. `executeOperationalPublicTokenLookup` e a rota produtiva permanecem no caminho integral.
- **BLOCK para selecionar a função no executor operacional ou aceitar AC3/AC5 da filha e AC9 da mãe.** Falta uma contraprova com journal **válido** alternativo e mesmo snapshot, uma fixture candidata V1 e paginação 128/129 pelo contexto com gateway real. A função compara os quatro campos do head, mas estes vetores ainda precisam provar a composição e a política de fallback no executor. AC9 também exige baseline grande e sondas concorrentes; esta fatia não as entrega.

## Leitura das fronteiras

| Fronteira | Evidência no código | Limite de prova |
| --- | --- | --- |
| Admissão | `executeOperationalPublicTokenLookupCandidateFixture` usa `contexts.get(context)` e o gateway, verifier, cliente, DB, anchor e `state.check` originais. Preserva `domainBusy`, modo supervisor `normal` e `assertOperationalSupervisorSession`; input inválido é capturado antes do `catch` e mantém 400. | A chamada via FD7 no teste injeta explicitamente a função candidata; o runner produtivo não a seleciona. Não há pin/release operacional novo. |
| Head e transações | Primeira transação captura `inspectMainCheckpointV2IndexedHead`, constrói prova e verifica head final; fecha antes de `observeHead`. Segunda transação compara `version`, `position`, `commitment`, `snapshot`, executa `finish` ou auditoria integral e verifica head final/fence. | O teste de drift físico deixa o boolean igual e obtém 503; não exercita append autenticado de journal com snapshot igual. Igualdade de root isolada nunca seria suficiente, embora o código compare os quatro campos. |
| Schema/fallback | Target0018 usa `prove`/`finish`; source0017 recebe `undefined`, faz `inspectFreshnessJournal` na primeira fase e novamente na segunda; V1 sem gateway vai diretamente ao caminho integral. Outro schema/índice/prova inválidos não viram `found:false`. | A contraprova source0017 adultera bytes entre fases e demonstra a segunda auditoria; não conta independentemente as duas. V1 é visível no código, sem teste pelo handler candidato. |
| Revogação/erros | `fence` revalida `state.check` e sessão FD6. UNKNOWN remoto define `recoveryRequired`; exceções dentro da composição viram 503, e `finally` fecha prova e libera `domainBusy`. | O `catch` não deve ser usado no futuro para converter erro de request em 503: hoje o parser fica fora dele. Repetir revogação em cada fronteira ao selecionar o caminho real. |
| Retorno | A função exige objeto com chave única `found:boolean` e devolve só esse boolean; teste HTTP/FD7 não mostrou token nem email nos corpos 200/404/503. | O teste usa canal/HTTP de fixture e handler injetado, não o loader de produção nem persistência de descadastro. |

## Contraprovas executadas e pendentes

Execução independente: Docker Linux/Node 22.23.5, rede desligada, `NODE_ENV=test`, `POSTA_TEST_SLICE=1`, `node --test tests/operational-unsubscribe-context-candidate.test.mjs tests/operational-public-unsubscribe-read.test.mjs tests/queue-result-operational-0018.test.mjs`: **15/15 PASS**, zero skips/falhas. Inclui UNKNOWN remoto e segunda chamada recusada; source0017 com corrupção física entre fases; FD6 revogado; schema target0018 com índice SQL extra; linha de token alterada após primeira prova; concorrência durante observeHead; HTTP 200/404/503 sem PII; regressão do handler público integral e `queue.result`.

Antes de seleção/aceite, executar:

1. Journal alternativo **válido**, com mesma `snapshot` mas `position/version/commitment` diferentes entre as duas transações; provar 503 por `sameHead`, sem depender de corrupção física, e registrar ausência de retorno positivo. Repetir com remote UNKNOWN/recovery.
2. Fixture V1 sem gateway pelo candidato, confirmando duas auditorias integrais, `observeHead`, FD6 revogado e retorno boolean; source0017 exato deve contar ambas as auditorias, e target0018 com índice/readset inválido deve falhar 503 sem fallback.
3. Paginação real no contexto/gateway, com 128/129 candidatos no mesmo prefixo ou construção adversarial equivalente que ultrapasse a primeira página, incluindo cursor trocado/repetido, root divergente e mais de uma ocorrência visível depois de candidatos ocultos. As provas atuais de páginas são do helper/fixture, não desse contexto.
4. Gate combinado após integração, revisão @architect/@qa e baseline AC9 representativa. A Story 1.2 continua `Draft`; nenhuma mudança de envio ou ingresso é autorizada por esta composição.

## Limites desta revisão

`git diff --check 6b7f417..fca1395` passou. O relatório @dev registra lint, typecheck, build e `npm test` com 2.196 PASS/115 skips/zero falhas; não repeti a suíte geral. Não houve AWS, SQLite de produção, ACK, grant, `DeleteMessage` ou envio.
