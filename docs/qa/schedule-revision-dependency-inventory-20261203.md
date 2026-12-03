# Dependências da revisão histórica no agendamento — 03/12/2026

Inventário produzido por SQLite Node22 a partir das migrações canônicas até0017, com foreign_keys/recursive_triggers ON e trusted_schema OFF. Nenhuma migração produtiva, operação de negócio ou alteração do runtime foi executada. O compilador em memória enumera20 statements fixos de initial/batch,29 tabelas acessíveis no bytecode,29 FKs no catálogo e31 objetos que mencionam campaign_revisions. Teste dirigido1/1 Node22 PASS; lint/typecheck PASS. Suíte geral convergida coordenada pelo parent.

## Evidência transitiva

- `campaign_job_approvals.revision` tem FK direta para `campaign_revisions.id`; INSERT approval em initial e batch compila acesso ao parent e quatro subprogramas de trigger, incluindo membership e contadores.
- `intake_revision_purpose_insert_guard` consulta `json_type/json_extract(r.payload, '$.window.purpose')`; INSERT purpose ocorre somente em initial quando o mapping está ausente. Precisa ramo compacto lazy com propósito de B autenticado.
- `campaign_schedule_staging_insert_guard` conserva ramo legado com JOIN histórico. EXPLAIN createHeader inclui esse acesso mesmo quando o scope selecionará o ramo compacto. Isso exige teste de execução lazy; não basta excluir o objeto do inventário.
- Outros parents históricos: `campaign_approvals.revision` e `campaign_revision_compact.revision`. Criação/aprovação/backfill não integram os writers initial/batch; podem conservar histórico e auditoria integral. Leituras de B não executam sua FK, mas o schema e o conjunto exato de writes devem continuar pinados.
- Efeitos indiretos compilados incluem campaign_queue_intent_counts, campaign_queue_campaign_counts, quota, staged bindings, consent, approvals, job_feedback, maintenance_send_attempts e queue_reconciliation_decisions. Os últimos também podem vir de guards de colisão/REPLACE; o bytecode é uma sobreaproximação, não prova de que o branch executará.

## Contrato da próxima migração

A arquitetura aprovou separar A, identidade referencial histórica, de B, projeção materializável estrita. A proposta reutiliza `campaign_revision_compact` como B: contém identidade, approvalId, purpose, sourcePayloadSha256, hashes de versão/audiência, versão da projeção e invalidações; já depende de rebuild integral e validações ativas. Não criar uma projeção redundante nem promover presença em A a elegibilidade.

A deve preservar cópia tipada/multiplicidades de todas as revisões, incluindo `id TEXT PRIMARY KEY` nullable e duplicatas NULL aceitas pela estrutura antiga. Nenhum ID/propósito fabricado, normalização ou CHECK novo que rejeite o domínio histórico. A migração deve comprovar cobertura de todos os vínculos antigos e preservar semântica FK. Updates/replacements/invalidações devem manter a origem auditável, sob captura/root/journal e fence existentes.

Migrar a FK dos job approvals para A e provar A pelo gateway. O guard de propósito usa CASE lazy: scope compacto presente exige B válida e purpose exato, sem fallback para payload em caso de B ausente/inválida; sem scope mantém o predicado legado. B permanece autenticada em sua totalidade, junto do estado/validação ativa/roots/members/jobs. Sua FK histórica pode permanecer somente porque B não é escrita pelo hot path. O catálogo0018, compiladores, rebuild e plano de migração precisam de revisão antes de qualquer seleção rápida. Pins antigos não serão estendidos por faixa ou versão inferida.

Antes da ativação: equivalência tipada/PK NULL/duplicatas, FK e rollback; execução de ramo compacto sem avaliar payload histórico; consumidor legado continua autenticação integral; ausência/troca de A/B/tenant/campanha/propósito, invalidação e fence; crash/reabertura/recovery sem duplicação; medição de bytes lidos com audiências crescentes. Nenhuma retirada da leitura histórica ou novo schema foi feita neste recorte.

## Artefatos e limites

`inspect-schedule-revision-dependencies.mjs` só aceita o catálogo canônico fixo; não recebe banco/SQL do chamador. O JSON registra SQL e bytecode resumido sem dados de negócio. EXPLAIN inclui ambos os ramos CASE, e o resultado declara admission=false e completeRuntimeReadset=false. Não é certificado de readset, prova de integridade nem autorização de envio.

Fontes: `scripts/inspect-schedule-revision-dependencies.mjs`, `tests/schedule-revision-dependency-inventory.test.mjs`, `docs/qa/schedule-revision-dependency-inventory-20261203.json`; decisão em `docs/architecture/nota-continuidade-testemunha-projecao-revisoes.md`. Log do teste: `/tmp/posta-revision-dependency-inventory-test.log`.
