# Contadores autenticados da fila — 02/12/2026

Recorte @data-engineer Story1.2/ADR019, em coordenação com @dev (proprietário da migração0012, certificados e publicação). [Hashes](campaign-queue-counters-20261202-hashes.json).

`server/campaign-queue-counters.mjs` oferece `CAMPAIGN_QUEUE_COUNTERS_SQL`, `initializeCampaignQueueCounters(db)` e `auditCampaignQueueCounters(db)`. Não migra implicitamente nem admite produção. A migração0012 deve instalar/inicializar sob contenção **antes** de criar o checkpoint V2. As três tabelas são dados de negócio normais, cobertos pela captura OLD/NEW, árvore primária, índices e journal existentes:

- `campaign_queue_quota(scope,pending_ses)`: singleton global, equivalente à consulta `posta_visible_jobs WHERE mode='ses' AND status IN ('queued','processing')`.
- `campaign_queue_campaign_counts(tenant,campaign,mode,total,queued,processing,staged)`: inclui todos os jobs físicos do grupo, inclusive antigos e IDs NULL. Grupos históricos podem permanecer com zero.
- `campaign_queue_intent_counts(intent_id,total,matching_mode,fully_bound,staged,queued,processing,pending_ses,visible)`: inclui somente jobs vinculados à sidecar/header com tenant/campaign/contact correspondentes. Fully_bound exige modo da intenção, aprovação para a revisão e consentimento com epoch/purpose da sidecar.

Triggers aplicam deltas por job (insert/delete/update), vínculo de consentimento e aprovação. Publicação do header, marcador e auditoria de cancelamento alteram somente a contribuição agregada: não percorrem os jobs do lote. Global usa `pending_ses * visible` por intenção mais os jobs legados sem sidecar. Processing continua contado quando a resposta do provedor fica incerta; accepted/suppressed/cancelled saem. Não foi inventado um status novo para a cota.

Identidades de headers/sidecars e vínculos mantêm as restrições de imutabilidade do schema0011. O módulo exige esses guards; não é um contador genérico para schemas que permitam reatribuir sidecars ou apagar headers. Full rebuild faz auditoria derivada contra a view física e todos os grupos, sem converter chaves NUL/BLOB em strings JS. O initializer aceita somente tabelas vazias e reconcilia o estado preexistente. Limites inteiros seguros recusam overflow/valores negativos.

**Política necessária:** todas as conexões writer do schema0012 precisam de `recursive_triggers=ON`, inclusive writers legados, para que REPLACE dispare os DELETE implícitos. O inicializador exige ON; o gateway V2 já fixa/confere ON. @dev recebeu o requisito para db/runner na integração0012. A auditoria de abertura detecta divergência, mas não substitui essa configuração dos escritores.

## Provas e integração

Catálogo ganhou `read_queue_quota_v1(scope)`, `read_queue_campaign_counts_v1(tenant,campaign,mode)`, `read_queue_intent_counts_v1(intent_id)` e `read_schedule_validation_v1(tenant,intent_id)`. O reader existente prova folha física, multiplicidade e faixa completa; singleton só é aceito com `complete:true`/cardinality1.

Gateway oferece `captureMainCheckpointV2ReadRoots(cap,{expectedGlobalRoot})` → receipt WeakMap original e `describeMainCheckpointV2ReadRoots(cap,receipt)` → raízes fixas de dependências/tabelas e índices. Cada uso exige mesma capacidade, transação ativa, fence e raiz global atual. O receipt não fornece autorização temporal nem identifica um COMMIT/BEGIN readonly feito diretamente pelo dono sem mudar a raiz; não pode substituir scope/clock/head revalidados após await. Baselines serializados são apenas dados e devem ser comparados com uma nova evidência autenticada.

Publicação V2 deve exigir total == matching_mode == fully_bound == staged == header.total, além do total físico do grupo campaign/mode, para não ignorar jobs antigos extras. Certificado de consentimento/aprovação e publication scope pertencem ao recorte de @dev. Contadores sozinhos não provam elegibilidade nem autorizam publicação.

## Evidência e limites

- **6/6 testes próprios PASS**: IDs NULL, modo/status, REPLACE, DELETE, rollback, preparação invisível, header sem marcador, publicação e conclusão, cancelamento/retry, bootstrap de histórico publicado e chaves com NUL; provas de quota/counter no gateway, reabertura e rollback de roots.
- Recuperação usa o executor/journal: confirmação perdida após commit local, reabertura integral e reconcileCommitted, sem nova reserva, sem repetir decremento e com apenas um registro de operação.
- **22/22 Node22 PASS**: seis de contador + oito gateway + cinco índices + três read-set, container sem rede. `/tmp/posta-quota-node22.log`.
- Lint/typecheck PASS; seis infos anteriores no lint. `npm test` iniciado em `/tmp/posta-quota-full.log`, sessão8542, resultado amplo pendente no handoff. Edição paralela de0012/domínio ainda em andamento.

O audit de bootstrap é integral por definição; as transições do contador não fazem scans do lote. Ainda não há benchmark10k/15k e quatro sondas concorrentes. O gateway atualmente processa todos os deltas intermediários capturados, inclusive atualizações repetidas de contadores; consolidar deltas líquidos poderá reduzir custo, mas não foi incluído sem prova própria. Não houve alteração de loader/selos congelados, execução AWS, envio ou aceite de AC9. A ação de QA anteriormente interrompida não foi retomada.
