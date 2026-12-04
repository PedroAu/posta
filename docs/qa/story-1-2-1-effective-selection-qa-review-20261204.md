# Story 1.2.1 — QA independente da seleção efetiva `a78b2c7` + `77da0b6`

Data: 04/12/2026. Revisão sobre a worktree isolada `codex/posta-qa-121-effective-selection-review-20261204`. Este parecer avalia o **código local candidato**, sem integração no main, AWS, banco do host, implantação, ingresso real, ACK ou envio.

## Vereditos separados

| Gate | QA | Alcance |
| --- | --- | --- |
| Integrar exatamente esta seleção em árvore local para os próximos gates | **GO/PASS** | O entrypoint FD7 operacional chama a composição autenticada; target0018 usa readset, source0017/V1 mantém auditoria integral, V2 intermediário e drift falham 503. Os testes focados e regressões abaixo passaram. Integração não é deploy nem aceite do host. |
| AC3 — duas fases, FD6, fence e confirmação | **GO técnico QA no candidato local; BLOCK para aceite formal da Story** | O código selecionado faz rollback antes de `observeHead`, marca latch em throw/UNKNOWN, revalida head completo e prova em segunda transação; FD6 revogado falha 503. O aceite formal depende do diff integrado e da convergência de @architect/@data-engineer/@qa na árvore final. |
| AC5 — matriz antes da substituição integral | **BLOCK para aceite formal** | A matriz está forte, mas a revisão cruzada e o gate da árvore integrada ainda não ocorreram neste checkpoint. O caso 128+1 real foi provado no gateway/readset sintético; não há ensaio de 129 linhas pelo entrypoint público selecionado. Registrar esse limite antes de marcar o checklist. |
| AC9 da Story 1.2 | **BLOCK** | Sem baseline de latência/responsividade representativa, demais readsets e evidência da origem/host qualificados. A Story mãe continua `Draft`. |

## Código selecionado e oráculos históricos

`executeOperationalPublicTokenLookup` agora chama `executeOperationalPublicTokenLookupSelected`; `runOperationalDomainRequests` mantém o handler fixo para a operação exata `intake.unsubscribe.inspect`. O wrapper `CandidateFixture` é só outra entrada guardada para a **mesma** composição e não permite escolha pelo payload FD7. O readset reusa DB/gateway/verifier/client/anchor do contexto, compara `version`, `position`, `commitment`, `snapshot` antes/depois, refaz a projeção com prova privada de uso único e retorna apenas `{found:boolean}`. Erros internos viram 503, sem `found:false` por falha. O ingress fechado chama a função selecionada somente para diagnóstico e ainda retorna `httpStatus:503`, `persistenceConfirmed:false`, `ack:false`, `deletePermitted:false`, `send:false`.

QA conferiu os **cinco testes históricos alterados**:

1. `architect-unsubscribe-fd7-selection-review.test.mjs`: target0018 com drift fora do readset passou a esperar 200 no entrypoint operacional; a injeção de handler continua ignorada e a observação é contada.
2. `qa-unsubscribe-fd7-selector-review.test.mjs`: o nome do teste foi corrigido; com `POSTA_TEST_SLICE=0`, o entrypoint operacional ainda responde 200 enquanto o wrapper de fixture recusa 503. A revisão anterior que atribuía esse 200 à auditoria integral é histórica.
3. `operational-public-unsubscribe-read.test.mjs`: a fixture positiva passou do schema V2 intermediário para target0018. O novo teste de seleção cobre separadamente o intermediário com 503 antes de observar a autoridade; os oráculos HTTP 200/404/503 e POST 503/400 permanecem.
4. `architect-unsubscribe-context-review.test.mjs`: V1 admitido chama agora o **handler operacional** e conserva auditorias integrais antes e depois de `observeHead`.
5. `helpers/operational-ingress-coordinator-child.mjs`: positivo usa target0018; negativo de V2 intermediário exige `verification:'unavailable'`, HTTP 503, zero reserva, persistência, ACK e envio. A fixture usa FD32/33, HTTP e RSA locais, sem peer produtivo.

A primeira descrição de teste em `tests/operational-unsubscribe-context-candidate.test.mjs:19` ainda diz “keeps the public executor on its historical path”. O oráculo executado passou, mas o título ficou obsoleto após a seleção efetiva; renomear na integração para não sugerir que o entrypoint público ainda faz auditoria integral. É ajuste editorial, não falha de comportamento.

## Execução QA

Em Docker Linux/Node 22.23.5, sem rede externa, QA repetiu oito arquivos dirigidos: `operational-unsubscribe-effective-selection`, `operational-unsubscribe-context-candidate`, `operational-public-unsubscribe-read`, `operational-unsubscribe-readset`, `qa-unsubscribe-fd7-selector-review`, `architect-unsubscribe-fd7-selection-review`, `architect-unsubscribe-context-review` e, explicitamente, `tests/queue-result-operational-0018.test.mjs`. Resultado **43/43 PASS, zero skips/falhas**; log `/tmp/posta-121-effective-selection-qa-directed-20261204.log` (SHA-256 `d39e0fa764bedce2de35ea2603a0633115766f73ca0b06dfe9d7b8193182093a`).

Contraprovas incluídas: FD7 target0018 200 com corrupção física fora do readset e sem reserva; source0017 200 íntegro e 503 após corrupção entre fases; V1 duas auditorias integrais; target0018 503 em schema/bytes alterados; V2 intermediário 503 antes de `observeHead`; UNKNOWN latch e canal fechado sem segunda observação; FD6 revogado 503. SQL/NULL, cursor/root/cardinalidade, `item.count`, one-shot e páginas 128/129 passaram na suíte do readset. GET HTTP 200/404/503 não expõe token/email no corpo; o token continua no request da rota existente. A suíte não é baseline de latência nem valida host real.

QA também repetiu `python3 tests/linux/run-operational-ingress-coordinator.py` em Linux: **7 casos PASS**, HTTP/FD32/33/RSA de fixture, `newReserves:0`, `persistenceConfirmed:false`, `ack:false`, `send:false`. Pelo blast radius do import direto, repetiu `python3 tests/linux/run-sns-certificate-client-tls.py`: **7 modos PASS**, TLS/RSA/FD33 locais, `ack:false`, `send:false`; o lookup concorrente continua recusado 503 durante a verificação SNS. Log local `/tmp/posta-121-effective-selection-qa-sns-certificate-20261204.log` (SHA-256 `98db9fe8a4b7f0dd6aaa11993be2f7f90f7ba2f338181c685e2334ac6c2d5bfa`).

O rodapé do `npm test` final do autor foi conferido diretamente: **2.340 testes, 2.202 PASS, 138 skips, zero falhas**, com SHA-256 `3568afed0aae2d7398d89c42eef886cbd1482168d8dea833074920e520311643` de `/tmp/posta-121-effective-npm.log`, igual ao relatório corrigido em `77da0b6`. A contagem parcial anterior não é usada. Os gates `npm run lint`, `npm run typecheck`, `npm run build` foram registrados PASS pelo autor; `git diff a78b2c7^..77da0b6 --check` passou nesta revisão. QA não repetiu a suíte ampla, pois reproduziu os vetores Linux e verificou o log final, sem alteração de código.

## Limites para a próxima decisão

O GO vale para **integração local exata** e testes na árvore combinada. Antes de aceitar AC3/AC5, confirmar os pareceres independentes convergidos, repetir gates no commit integrado e resolver no checklist o alcance do caso 128+1 no gateway versus no entrypoint selecionado. AC9 permanece separado. Este parecer não qualifica a cópia P1/V0 como origem de produção nem autoriza operação externa.

File List QA: este relatório e a seção `QA Results`/File List da Story 1.2.1. Nenhum servidor ou teste foi alterado por QA.
