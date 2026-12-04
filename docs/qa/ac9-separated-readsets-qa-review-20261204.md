# QA independente — AC9 separado e readsets operacionais

Story [1.2](../stories/1.2.story.md), commits integrados `25b46e6` e `09b099e`, revisão de 04/12/2026. Escopo: diagnóstico sintético em processos separados e contrato candidato de leituras autenticadas. Nenhum envio, AWS, deploy ou código produtivo foi executado/alterado nesta revisão.

## Pareceres separados

| Objeto | Gate @qa | Razão |
| --- | --- | --- |
| Integrar diagnóstico AC9 e contrato candidato como evidência local | **PASS** | A fixture e o JSONL são reproduzíveis e os limites estão declarados; o contrato rastreia consultas e lacunas reais do catálogo sem substituir a auditoria física. |
| Substituir reconstruções integrais por readsets em produção | **BLOCK** | Ainda faltam decisão @architect, catálogo/migração/pins, prova completa da view e das ausências, equivalência sob escrita/recovery e teste adversarial da implementação. |
| Aceitar AC9 ou habilitar ingresso/envio | **BLOCK** | A amostra tem 129 contatos, duas sondas por rota, autoridade/supervisor de fixture e feedback/descadastro sem ingresso implementado; não há baseline representativa nem release systemd validada. |

## Evidência verificada

- Executei `python3 -m unittest tests.schedule_separated_socket_test -q` em Docker Linux `node:22.23.5-bookworm`, sem rede, com limite de 2 GiB e 64 PIDs: **1/1 PASS** em 19,7 s. O smoke exige processos distintos, cinco commits para um contato, sessão/relatório/pausa/retomada com sucesso, `ac9Accepted:false` e descadastro/feedback sem `200`. Não verifica identidade da release nem durabilidade externa.
- Recalculei o SHA-256 do [JSONL de 129 contatos](ac9-separated-processes-20261204.jsonl): `b520f906a65f6b11db8a1c071c7d725fdf63f8049be0030383104fd68c9d6d6f`, igual ao relatório. Os cinco hashes de launcher, driver, coordenador, aplicação e transporte publicados no [diagnóstico](ac9-separated-processes-20261204.md) também coincidem com os arquivos integrados. O JSONL registra `completed:true`, `timedOut:false`, PIDs separados, sete commits de agenda, quatro de controle, head 11 e `ac9Accepted:false`.
- Conferi o código de `campaignReportInTransaction`, `inspectPublicTokenInSnapshot`, `inspectQueueControl`, `executeOperationalQueueRequest`, `executeOperationalQueueCleanupTick`, a view `posta_visible_jobs` e o catálogo V2. `queue.report` agrupa jobs visíveis com `job_feedback`; o catálogo tem `read_jobs_campaign_v1` e `read_jobs_token_v1`, mas nenhum índice de feedback. O lookup público usa `LIMIT 2`; controle `resume` consulta tentativas `prepared`/`uncertain` globalmente; cleanup ordena por `created_at,operation_id` e processa até 128 jobs por `rowid`. O [contrato candidato](../architecture/ac9-operational-readsets-candidate-20261204.md) cobre esses pontos e preserva `observeHead`, fence, journal e revalidação após `await`.
- `git diff --check` para os dois commits passou. O @dev registrou lint/typecheck/build, Node 2.196 PASS/95 skips/0 falhas e Python 817 testes/94 skips; @data-engineer registrou lint/typecheck/build e Node 2.196 PASS/95 skips/0 falhas. Esta revisão repetiu o smoke e hashes, não duplicou as suítes completas.

**Lacunas identificadas na primeira versão (`09b099e`):** `queue.control` em `resume` chama `requireCampaignApproval` → `inspectCampaignApproval` → `sameRevision` → `snapshot`; a última recompõe conteúdo, settings do tenant, contatos, audiência e supressões. Provar só revisão/aprovação/estado da campanha não preserva esse predicado. A futura prova de mutação também precisa cobrir efeitos `OLD`/`NEW` dos triggers. Em cleanup, a seleção e os 128 jobs dependem de `rowid`, ainda sem índice autenticado equivalente. Para relatório e token, a prova da view precisa preservar cardinalidade/multiplicidade exata, inclusive vínculo com `job_feedback` e antijoin de cancelamento. Esses pontos impedem usar o contrato como autorização de substituição; o menor recorte plausível após decisão arquitetural é `intake.unsubscribe.inspect` somente leitura, com a view integralmente provada.

## Condições para o próximo gate

1. @architect decidir versão de catálogo e migração/pins para `job_feedback`, ausência global de tentativas `prepared`/`uncertain`, ordem/`rowid` de cleanup, conteúdo/settings/contatos/supressões/audiência de `resume`, efeitos `OLD`/`NEW` dos triggers e todas as relações da view, incluindo materialização, auditoria de cancelamento e controle de estado.
2. @dev/@data-engineer implementar provas de presença, ausência, multiplicidade, cardinalidade e linha física no mesmo snapshot e repeti-las após `observeHead`, sob FD6/fence. Falta de prova deve conservar `503` ou a auditoria integral sob a mesma exclusão; nunca inferir ausência de página incompleta.
3. @qa confrontar o resultado com SQL atual em cenários de staging não publicado, cancelamento, feedback, token duplicado, tentativa incerta, sessão/fence revogados, resposta perdida, cleanup parcial e recovery. Medir baseline comparável em processos separados e sondas implementadas; manter `ac9Accepted:false` até cumprir o AC inteiro.

**Limite:** o diagnóstico localiza custo inclusivo de reconstrução nesta fixture, sem demonstrar desempenho de produção, entrega de email ou prontidão operacional. A Story 1.2 permanece `Draft` e AC9 aberto.

## Adendo QA — contrato corrigido `df78426`

**GO documental** para o desenho candidato revisado e para preparar somente `intake.unsubscribe.inspect` de leitura. O diff `09b099e..df78426` altera apenas contrato e Story 1.2; `git diff --check` e links locais passaram. A nova redação exige paginação completa do índice secreto de token com cursor/fim provados, multiplicidade exata do `LEFT JOIN`/`LIMIT 2` por ocorrência visível, variante de view/schema pinada e nova prova depois de `observeHead`. Ela mantém `queue.report`, `queue.control` novo e `automatic.cleanup` na auditoria integral e documenta as lacunas de feedback, aprovação/triggers e `rowid` identificadas acima.

**BLOCK para substituir a auditoria integral, aceitar AC9 ou habilitar ingresso/envio.** Ainda não há decisão final @architect sobre schema/view/pins do primeiro recorte, implementação, prova adversarial de equivalência e baseline representativa. Nenhum teste produtivo ou AWS foi executado neste re-review documental; os gates de código/smoke da revisão inicial permanecem no escopo dos bytes então testados.
