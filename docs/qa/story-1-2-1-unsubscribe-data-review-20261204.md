# Story 1.2.1 — revisão independente @data-engineer do checkpoint privado

Revisado `f3c52be` em `/private/tmp/posta-121-unsubscribe-dev-20261204` contra o [contrato fechado](../architecture/ac9-unsubscribe-inspect-readset-v1-20261204.md), a [Story 1.2](../stories/1.2.story.md), a Story 1.2.1 presente no checkpoint @dev e o SQL de `posta_visible_jobs` em `server/campaign-queue-controls-schema.mjs`. Esta revisão **não integrou** o commit @dev nem alterou código produtivo.

## Pareceres separados

- **GO de dados para integrar o checkpoint como módulos privados não selecionados**, sujeito ao parecer independente @qa e aos gates da integração. O `rg` de imports encontra o novo readset somente no dispatcher do gateway e nos testes; `executeOperationalPublicTokenLookup` ainda não o usa. O checkpoint não adiciona escrita, grant, ACK, envio ou caminho público novo.
- **BLOCK para ligar ao contexto/FD6 e substituir a auditoria integral.** O código atual recebe apenas `expectedRoot`; o contexto ainda não captura/compara o head completo (`version`, `position`, `commitment`, `snapshot`) em duas transações ao redor de `observeHead`, não revalida sessão FD6 nessa composição, não exerce fallback source0017 via executor e não prova os erros 503 do target0018 no transporte público. AC3/AC5 da filha e AC9 da mãe permanecem abertos.

## Checagem do readset

| Propriedade | Evidência no checkpoint | Limite |
| --- | --- | --- |
| Cinco índices e schema | `operational-unsubscribe-readset.mjs` exige `read_jobs_token_v1`, `read_staged_job_v1`, `read_staging_id_v1`, `read_materializations_v1`, `read_schedule_audit_v1` uma vez no recibo de roots; aceita apenas `REVISION_IDENTITY_SCHEMA_PINS.target`, retorna `undefined` no source0017 exato e falha 503 nos demais. | A seleção de gateway/anchor/catálogo pela release continua responsabilidade do contexto; o módulo compara catálogo antes/depois, mas não o escolhe operacionalmente. |
| SQL da view | A projeção reproduz `mode IN ('smtp','ses','ses-test')`, LEFT JOIN por `b.job=j.id` e `h.intent_id=b.intent_id`, ramo `j.id`/`b.intent_id` NULL, `b.job IS NULL AND j.status!='staged'`, predicados de m e antijoin de `cancel`. O CASE de controle altera apenas `status`, não o filtro desta consulta. | Tipos/encodings não representáveis falham 503; essa recusa fechada não é equivalência de resposta para dados malformados, e o pin0018 precisa ser preservado. |
| Multiplicidade e ausência | `item.count` multiplica ocorrências de j/b/h; m/a são booleanos após leitura integral de seus intervalos. Zero visível requer exaustão; duas ocorrências falham 503, sem deduplicar token ou tenant. | Os testes de projeção usam SQL da view em schema sintético permissivo; o teste com gateway target0018 cobre ausência e um job visível, não toda a matriz staged sob gateway real. |
| Páginas e roots | Cada busca começa sem cursor, repassa somente `nextCursor`, limita 128 itens e rejeita ciclo, página vazia intermediária, cardinalidade divergente, index/global/primary roots divergentes e terminal isolado. O gateway verifica a prova Merkle e linha física em `pageMainCheckpointV2ReadSet`. | A fixture de 128/129 páginas prova a lógica local de encadeamento; é preciso testar paginação real do gateway/contexto antes de selecionar o caminho. |
| Prova e duas fases | Dispatcher fixa operação, guarda snapshot/changeCounter/dataVersion, fence e transação síncrona; WeakMap one-shot vincula DB, gateway, root, anchor, request, schema, catálogo, transcrição e resultado. `finish` reconstrói e compara. | Os testes chamam `prove`/`finish` diretamente, sem `observeHead`, identidade completa do journal, modo normal e FD6 do contexto. |

## Antes de ligar o contexto

1. Selecionar fastpath somente com gateway V2 **original** e schema target0018 pinado; source0017 e V1 conservam as duas auditorias integrais. Qualquer outro schema V2, índice ausente ou prova inválida deve falhar 503, sem fallback. Exceções cruas do gateway/catálogo também precisam ser traduzidas pelo contexto para 503 sem virar `found:false`. Testar isso pelo executor, inclusive `observeHead` UNKNOWN e revogação FD6 entre fases.
2. Fazer prova na primeira transação e `finish` em nova transação após `observeHead`; comparar head completo e catálogo/anchor, fechar transações/provas em todos os erros e revalidar fence imediatamente antes da resposta pública. Não transformar root igual em permissão para reutilizar a primeira transcrição.
3. Repetir a matriz da view com gateway target0018, inclusive staged publicado/não publicado, `NULL`, cancelamento de intenção versus controle, token estrangeiro e multiplicidade; manter as fixtures permissivas para duplicatas impossíveis sob o schema pinado. Testar páginas reais e regressões de `queue.result`, relatório, controles e cleanup.

## Gates observados nesta revisão

`git diff --check 95882c9..f3c52be` passou. Reexecução independente em Docker Linux/Node 22.23.5, rede desligada e `POSTA_TEST_SLICE=1`: `node --test tests/operational-unsubscribe-readset.test.mjs` passou **8/8**, zero falhas/skips. O relatório @dev registra lint/typecheck/build e suíte Node geral 2.298 testes/2.196 PASS/102 skips/zero falhas; esta revisão não repetiu a suíte geral. Nenhum AWS, SQLite real de produção, ingresso, ACK ou envio foi exercido.
