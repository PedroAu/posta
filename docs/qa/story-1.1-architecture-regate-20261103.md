# Story 1.1 — revisão arquitetural independente do rework

**Data:** 2026-11-03  
**Resultado:** FAIL para os bytes revisados; esta é uma pré-revisão, não o gate final.  
**Escopo:** vínculos de jobs, invalidação, verificação pontual e validação do schema. Reproduções em SQLite temporário/memória com transporte simulado.

## Achados de alta prioridade

### ARCH-R1 — Validação do schema ignora diferenças semânticas em literais SQL

`validateSchema` em `0002-campaign-approval.mjs` normaliza o SQL inteiro para minúsculas e comprime espaços, inclusive dentro de literais. Em banco em memória, criei o schema substituindo `'campaigns'` por `'CAMPAIGNS'` nas triggers. O validador aceitou o schema alterado; depois, uma alteração de assunto em entidade `kind='campaigns'` deixou `campaign_revisions.invalidated_at = null`. Isso altera o comportamento de invalidação e pode tornar insegura a guarda pontual, que depende dos registros de invalidação.

**Ação:** comparar DDL sem alterar o conteúdo de literais e identificadores delimitados; se equivalência não for demonstrável, rejeitar a variante. Testar maiúsculas, espaços e escapes em literais, nas validações de todas as versões aplicáveis, e verificar que o preflight/runner recusa antes de mutar.

### ARCH-R2 — Job aprovado pode ser substituído por INSERT OR REPLACE

A trigger `approval_job_content_immutable` bloqueia `UPDATE`, mas não impede substituição. A partir de fixture aprovada e enfileirada, executei `INSERT OR REPLACE INTO jobs ... SELECT ...` sobre o mesmo `id`, modificando `subject`. O comando foi aceito; o assunto adulterado permaneceu e `requireApprovedJob(... status='queued')` retornou `true`. O vínculo persistido sobreviveu à substituição no teste.

**Ação:** impedir substituição/exclusão de jobs vinculados e testar `INSERT OR REPLACE`, conflitos em outras restrições únicas e configurações efetivas de foreign keys e `recursive_triggers`. Garantir que o comportamento seja fail-closed sem depender de configuração implícita por conexão.

### ARCH-R3 — Campanha aprovada pode ser substituída sem invalidação

Na fixture aprovada e enfileirada, `INSERT OR REPLACE INTO entities` com a mesma chave e assunto alterado não disparou as triggers de `UPDATE`/`DELETE` esperadas na configuração padrão. `invalidated_at` permaneceu `null` e `requireApprovedJob` retornou `true`. A prova não dependeu de envio real.

**Ação:** proteger a substituição de entidades de campanha e garantir invalidação permanente para os tenants antigo e novo. Cobrir `INSERT OR REPLACE`, conflitos de chave, remoção/recriação, edição e reversão em testes com as configurações de conexão da aplicação e runner.

## Verificações e limites

- `node --test tests/campaign-approvals.test.mjs tests/campaign-approval-queue.test.mjs`: 11/11 passaram; não cobrem os três cenários acima.
- A revisão anterior identificou custo de reconstrução de audiência e corrida no snapshot. O código atual introduz guardas pontuais e nova checagem de invalidação; não concluo que todas as corridas estejam resolvidas por esta inspeção.
- A última verificação antes do adaptador não pode impedir alteração ou cancelamento depois que a chamada externa começa; essa fronteira deve permanecer explícita.
- A inspeção paginada de snapshot estava sendo implementada por outro agente e não foi avaliada aqui.
- Nenhum banco operacional, `.env`, rede, provedor real, deploy ou envio foi acessado.

## Proveniência dos arquivos revisados

| Arquivo | SHA-256 |
| --- | --- |
| `server/migrations/0001-current-schema.mjs` | `0708ce94c1f7465d92bf16ee3642dd9e779a6df0b2fad492d4f03e4df7874c41` |
| `server/migrations/0002-campaign-approval.mjs` | `6ba45b15441849912a4a4730ec2ffe9fc48e08370ff593a1fe4a4e3fca61101e` |
| `server/migrations/runner.mjs` | `4dd30b094c31a6455c9fc211bfe657f34b36e47bacc39790eb09899fa28a03fa` |
| `server/campaign-approvals.mjs` | `7cae995bfca1336ea9aac68587dc05ee0e62edbded06ea69c9365bf03037228c` |
| `server/app.mjs` | `32ebe7ed7e430a0f7a2e94bf4094ff9e843d94c1455f322130a3e5fc2b6d2c7a` |
| `tests/campaign-approval-queue.test.mjs` | `aadc16f29ffa823717e79de8e1cbc415b5926c7a2f65f4ec8c1a515f6f325b1a` |

Corrigir os achados e repetir os testes e a revisão sobre os novos hashes antes de promover a Story 1.1.
