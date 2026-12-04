# Story 1.2.1 — gate QA consolidado AC3 e AC5 no commit integrado `808f773`

Data: 04/12/2026. Revisão independente em worktree isolada baseada em `808f773`. Escopo: **aceite funcional local** de `intake.unsubscribe.inspect`, no código integrado e em fixtures Linux. Nenhuma AWS, host SQLite real, deploy, push, descadastro persistido, ACK ou envio.

## Decisões separadas

| Gate | Decisão QA | Alcance |
| --- | --- | --- |
| **AC3 — duas fases autenticadas** | **GO formal QA local** | O handler operacional selecionado fecha a primeira transação antes de `observeHead`; confirmação, head completo, FD6/fence e prova privada são revalidados em nova transação. UNKNOWN/throw, revogação e drift falham 503 sem resultado parcial. |
| **AC5 — matriz de prova antes da substituição integral** | **GO formal QA local** | SQL/NULL/multiplicidade, paginação 128/129, cursor/root/schema/catálogo/fence, source0017/V1, duas fases e FD7 selecionado têm oráculos executados. Pareceres independentes QA/dados/arquitetura e gates da árvore integrada estão presentes. **Não resta lacuna funcional local de AC5 neste escopo.** |
| **AC9 da Story mãe 1.2** | **BLOCK** | Não há baseline representativa de latência/sondas concorrentes nem cobertura dos outros readsets; Story 1.2 continua `Draft`. |
| **Produção, P1 real, ingresso durável, ACK, agendamento ou envio** | **BLOCK / sem autorização** | Fixtures sintéticas e gates locais não qualificam origem/host, autoridade externa, release, SES ou operação real. A Story 1.2.1 pode permanecer `InProgress` até a decisão de lifecycle @po; este parecer não altera status nem habilita release. |

## Matriz confrontada com o contrato e o checklist

| Requisito | Prova no conjunto final | Limite preservado |
| --- | --- | --- |
| SQL pinada, NULL, LEFT JOIN, multiplicidade, `item.count`, EXISTS/NOT EXISTS | `operational-unsubscribe-readset.test.mjs` cobre legado/staged/cancel/controle, tipos NULL, 129 candidatos ocultos, duplicação física e contagem dois; `data-unsubscribe-effective-selection-review.test.mjs` compara o FD7 selecionado com `SELECT id,tenant,token` da view após publicação sintética. | Vetores proibidos por constraints 0018 foram exercitados no avaliador puro, conforme o contrato; não se relaxou o pin no handler. |
| Cursores, raízes, cardinalidade e one-shot | Testes do readset e contraprovas `architect-unsubscribe-readset-review` recusam página terminal isolada, cursor/raiz/índice/schema adulterados, linha física divergente, marca fechada ou reusada. | São provas locais do gateway/readset privado, não inventário do host. |
| Source0017/V1, outro V2 e target0018 | `operational-unsubscribe-effective-selection` e `architect-unsubscribe-effective-selection-review` mostram duas auditorias integrais source0017 e erro antes de `observeHead` em corrupção; `architect-unsubscribe-context-review` chama handler operacional em V1 e audita antes/depois. V2 intermediário/target0018 inválido retorna 503, sem fallback. | Não valida schema de origem P1 real. |
| Duas fases, `observeHead`, FD6/fence/latch | Código selecionado faz rollback, observa, compara `version/position/commitment/snapshot`, reabre transação e refaz prova/transcrição. Testes de contexto, latch e seleção cobrem journal válido avançado com snapshot igual, transporte quebrado ou UNKNOWN com latch, sessão FD6 revogada, exclusão de domínio e 503. | Autoridade e sessão são de fixture; não substituem peer/FD6 de produção. |
| 128+1 pelo FD7 efetivo | Teste integrado `operational-unsubscribe-page129-fd7` publica job, monta 129 `cancel`, restaura trigger **antes** de checkpoint/journal, autentica head e recarrega contexto. Gateway na mesma raiz entrega 128+1; FD7 retorna `{found:false}` após 258 preparações físicas (129 por fase), um `observeHead` e zero `reserve`. Falha no acesso 129 retorna 503 antes de observar. `qa-unsubscribe-page129-cleanup` confirma restauração de `DatabaseSync.prototype.prepare`. | A trigger foi contornada só para criar história adversarial impossível por escrita normal. O contador mede preparações físicas, não chamadas internas de página; a divisão 128+1 decorre da leitura gateway na mesma raiz e do `limit:128` do consumidor selecionado. Isso satisfaz o oráculo **local** sem declarar origem produtiva. |
| FD7/ingress e efeitos | Testes GET/FD7 retornam apenas `{found:boolean}` ou erro, preservam 200/404/503 e corpo sem token/email; regressões `queue.result` passaram. Ingress fechado com FD32/33/RSA devolve 503, `persistenceConfirmed:false`, `ack:false`, `deletePermitted:false`, `send:false`, sem reserva. | O token continua no request existente; a prova de resposta não é auditoria de todos os logs. O teste de 129 confere head e audit após lookup, não hash de todos os bytes SQLite. |

O contrato AC5 pede páginas 128/129 em fixture gateway/avaliador e regressões via contexto/FD6. O conjunto final inclui também a passagem de 129 pelo **entrypoint FD7 selecionado**, encerrando a lacuna identificada no parecer anterior. A história sintética é adequada como contraprova adversarial do leitor; não demonstra que o produto pode gerar 129 cancelamentos normais. Os pareceres de dados e arquitetura sobre a seleção efetiva e o vetor 129, o QA anterior e os gates integrados compõem a revisão convergente exigida por AC5. O checklist de execução/Status da Story não foi alterado por QA; @po pode registrar o lifecycle usando este gate.

## Gates e reprodução

QA repetiu no commit `808f773`, em Docker Linux/Node 22.23.5 sem rede, `node --test --test-concurrency=1` para nove arquivos: readset, contraprovas de readset, seleção FD7, contraprova SQL de dados, contraprovas arquiteturais de seleção/contexto/latch, QA 129 com teste principal e regressão `queue.result`. **39/39 PASS**, zero skips/falhas. Log local `/tmp/posta-121-ac5-final-qa-linux-20261204.log`, SHA-256 `5b854cb3f63988687df7ac80c5ccbc45b03248df4bbfe0a9de5bc75d990fcbb8`.

Conferidos os seis logs do [gate integrado de 129](local-integration-page129-fd7-20261204.md) por SHA-256 e rodapé: lint, typecheck, build PASS; `npm test` **2.346 testes, 2.202 PASS, 144 skips, zero falhas**; Linux final com QA novo **15/15 PASS**. Os hashes `3a96beb…`, `809ef3ab…`, `681c6fa…`, `de519056…`, `caf73071…` e `2a0d59b2…` coincidem com os arquivos `/tmp/posta-final-page129-{lint,typecheck,build,test,linux,qa-linux}-20261204.log`. A última prova 129 Linux inclui os oráculos finais; o npm macOS a pula, razão para usar ambos os gates. `git diff --check` passou nesta worktree.

Nenhum arquivo de servidor mudou depois do diff de seleção efetiva já revisado até `808f773`; o recorte posterior adicionou fixture, testes e pareceres. A verificação é do **código local**. Tempos de testes não são benchmark AC9.

File List QA: este parecer e a seção `QA Results`/File List de `docs/stories/1.2.1.story.md`. Nenhum código ou teste foi modificado por esta revisão.
