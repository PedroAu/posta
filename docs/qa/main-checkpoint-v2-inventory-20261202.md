# Inventário do checkpoint principal — Story 1.2, 02/12/2026

Responsável: @data-engineer. Este relatório prepara a implementação do contrato incremental do ADR-019; não aceita AC9 nem autoriza envio. A investigação precedeu o incremento de primitivas descrito em `main-checkpoint-v2-primitives-20261202.md`; módulos existentes do produto permaneceram intactos.

## Evidência e escopo

O arquivo `main-checkpoint-v2-inventory-20261202.json` contém o catálogo executado das migrations 0001–0010 em SQLite transitório, colunas via `table_xinfo`, PK, índices, FKs, os SQLs dos 96 triggers e inventário estático de ocorrências SQL/abertura de conexão em **todos** os arquivos `.mjs/.js/.py/.sql` sob `server/` e `scripts/`, com linha e SHA-256 de cada fonte. Não há diretório `bin/` neste checkout. A extração inclui comentários e fixtures; presença no inventário não significa alcançabilidade produtiva. SQL dinâmico e delegação são analisados abaixo, e não se consideram resolvidos por expressão regular. O checkout tem alterações concorrentes: os hashes indicam precisamente o instante observado.

Catálogo: 30 tabelas, 96 triggers, nenhuma tabela sem PK declarada. As 15 tabelas com componente PK que permite NULL são `campaign_approvals`, `campaign_job_approvals`, `campaign_revisions`, `contacts`, `entities`, `intake_consent_audit`, `intake_job_consent`, `intake_revision_purpose`, `job_feedback`, `jobs`, `meta`, `provider_events`, `sessions`, `tenants`, `users`. Em tabelas rowid isso permite mais de uma linha com PK NULL; a identidade lógica simples pela PK perderia multiplicidade. `sns_event_identities` é a única `WITHOUT ROWID`. Todas as FKs observadas são `NO ACTION` em delete/update; não há FK CASCADE no catálogo atual, mas há cascatas funcionais via triggers.

Adições fora das chamadas `migration.up`: o runner cria `schema_migrations` com `id TEXT PRIMARY KEY` nullable (`server/migrations/runner.mjs:24`); o protocolo cria `posta_freshness_head` e `posta_freshness_log` (`server/intake/journal-schema.mjs:1`). O head usa INTEGER PK; o log usa TEXT PK nullable, validado de forma mais estrita pelo verificador de journal. O V1 cobre schema completo e dados de todas as tabelas, exceto **linhas** desses dois journals. Não se pode excluir `schema_migrations`, tabelas desconhecidas ou triggers de uma V2 por uma lista parcial de nomes. As tabelas próprias da nova árvore precisam de regra explícita de exclusão circular e autenticação de schema.

## Escritores e fronteiras

| Caminho | Dados/efeitos | Fronteira observada e trabalho V2 |
|---|---|---|
| `server/db.mjs:9,80,100,139,173` | bootstrap schema, signing key, entities UPSERT, contacts, suppressions, jobs, seed tenants/users | Store legado expõe DB; `createStoreFromValidatedConnection` inspeciona schema e usa guard, que não é capturador de mudanças nem executor autenticado. Portar escritores ou manter inadmissíveis na geração V2. |
| `server/app-core.mjs:211,288,327,430,565,614,634` | sessões, cadastro, tenant/settings, contatos/importação/remoção | Inclui `.save/.addContact/.suppress` delegados ao store. Sessão também muda raiz: não pode ignorar login/logout para acelerar agenda. |
| `server/app-core.mjs:769,907,928,1015,1038,1057,1067,1208,1336,1413` | jobs teste/fila, vínculo approval/purpose/consent, materialização, cancelamento, entities, meta | Materialização atual insere toda audiência; marcador V2 requer leitores compatíveis e transação final limitada. |
| `server/app-core.mjs:1532,1538,1591,1611,1624,1632,1714` | worker supressão/simulação/claim/retry/accepted/failed; recuperação startup processing | Um wrapper apenas na rota de agenda não cobre worker, startup nem feedback. |
| `server/campaign-approvals-engine.mjs:69` | invalida e insere revisions/approvals | Trigger de revision expande audiência inteira. Não confundir uma INSERT externa com custo O(1). |
| `server/campaign-schedule-intents-engine.mjs:65,109,168,186,197` | intents, audit, operações idempotentes; savepoint/rollback | Produtivo: `operational-schedule-domain/statements` → decisão privada → executor sob FD6/FD7. Captura precisa reverter deltas no rollback de savepoint. |
| `server/consent-operations.mjs:68,113,151`; `server/consent-ledger.mjs` | operações, epochs, auditoria e vínculo job/consent | Produtivo consent usa decisão privada no executor. Helpers de ledger têm escrita SQL e são chamados por materialização/replay. |
| `server/maintenance.mjs:33,57`; `server/maintenance-v2.mjs:124,170,229,269,328` | leases/meta, maintenance_operations, attempts, jobs | O nome V2 não prova que mutação entra no journal do main. Não admitir conexão paralela como atalho para não bloqueio. |
| `server/queue-reconciliation.mjs:101`; `server/ses-events.mjs:276,285` | reconciliação, identidades SNS, feedback e supressão delegada | Provar inclusão no gateway antes de habilitar por geração incremental. |
| `server/intake/replay.mjs:100–117`; `sns-replay.mjs:121–134`; `ensure-suppression.mjs:8` | revoke epochs, audit/effects/applied, contacts/jobs, suppressions, SNS/feedback | Mutação main e mutação spool são separadas; marcadores spool não podem mascarar falta de commit main. |
| `server/intake/async-commit-executor-engine.mjs:524,525,562,580,598,602,603` | journal/head, snapshot, commit/reconcile; efeitos de domínio e ensaios | Ponto de integração da raiz V2 e do protocolo reserve/confirm. Antes/depois remote await e antes commit continuam fenced; rehearsals não equivalem a capacidades produtivas. |
| `server/migrations/runner.mjs`; migrations0001–0010 | DDL e ledger, migração administrativa | Schema runtime imutável; transição isolada autenticada, não ALTER ao vivo. |
| `server/intake/generation-copy-candidate.mjs:109`; `operational-recovery-generation-genesis-installer-v2.mjs:596` | cópia/gênese, reset journal e head na nova geração | Seleção explícita V1/V2 e lineage. Não recalcular/reinterpretar head velho como V2. |
| `scripts/apply-history-tags.mjs:34`; `scripts/maintenance-control.mjs`; canários/fixtures listados no JSON | operador/CLI e instrumentação escrevem por conexões próprias | Classificar acesso físico e recusar execução concorrente na geração protegida. Nenhum script fica autorizado só por estar instalado. |

Os outros arquivos SQL do inventário são schema/leitura, spool separado (`spool-store`, `private-async-spool`, `spool-sequence-candidate`), authority/witness experimental SQLite separado, candidatos de provenance e fixtures. `envelope.mjs` contém vocabulário/política SQL, não execução de dados de campanha. `recovery-barrier.mjs` e `experimental-initial-provision-journal.mjs` alteram journal/initialização, não devem ser tratados como escritores de negócio comuns. Inventário estático completo está no JSON; uma afirmação de cobertura operacional requer testes de cada família acima e do gateway de conexão.

## Triggers, REPLACE e custo oculto

- `0002-campaign-approval.mjs:17` (`approval_members_populate`) insere N `campaign_revision_members` ao inserir uma revision. Triggers `approval_campaign_*`, `approval_contacts_*`, `approval_{contacts,suppressions}_{insert,update,delete}` e `approval_tenant_*` invalidam revisões/aprovações; os guards também leem ausência/membership. A mudança de uma linha pode tocar muitas revisões.
- Os comentários e guards de `0002:75,99,104,124` tratam eviction implícita por `INSERT/UPDATE OR REPLACE`, inclusive colisão com outra identidade/tenant. `recursive_triggers` não é uma configuração que possa ser presumida; qualquer captura por DELETE trigger precisa fixar a política e demonstrar equivalência com todos os guards existentes.
- `consent-ledger.mjs` tem guards de contato/job/época e materialização com joins/counts sobre toda a fila. O trigger de materialização atual faz contagem integral de jobs. Substituir checkpoint não elimina esse custo de publicação.
- Migrations0004/0005/0006/0007 e consent-ledger impõem imutabilidade e transições. Falhas de trigger, rollback da transação e rollback de savepoint não podem deixar deltas no índice incremental.
- `0010-consent-suppression-guard.mjs:14` apenas acrescenta guard de supressão case-insensitive no vínculo de consentimento; não captura mutações. O catálogo bruto, índices e todos os triggers precisam permanecer pinados.

## Leitores e completude

| Leitor | Obrigação para V2 |
|---|---|
| `main-checkpoint.mjs:26`; `freshness-journal-verifier.mjs:266,307,746` | V1 autentica catálogo/rows completos com integrity_check, ordenação por todas as células e HMAC; yields não soltam transação. V2 mantém auditoria integral bootstrap/recovery e separa rotina incremental. |
| `async-commit-executor-engine.mjs:562,580,598` | Hoje verifica antes reserva, novamente após reserva e calcula snapshot após efeito. Só trocar último snapshot conserva scans completos anteriores. |
| `session-identity.mjs`, `operational-consent-domain.mjs`, `operational-schedule-domain.mjs` | Autenticação usuário/tenant/sessão, conflito de operação e autorização também dependem de leitura íntegra. |
| `operational-schedule-statements.mjs`; `campaign-schedule-evaluation.mjs`; approvals/intents engines | Ausência de cancelamento/materialização/tentativa, público completo, revision/approval/settings/suppression e estado de operação exigem prova de ausência/range, não somente verificação dos resultados devolvidos por SQLite. |
| `app-core.mjs`; `campaign-report.mjs`; `db.mjs`; `queue-reconciliation.mjs`; `maintenance-v2.mjs` | Listas de jobs, métricas, controle da fila, seleção do worker e feedback precisam excluir staged ainda invisível; registros legados conservam significado. |
| `token-reference-snapshot.mjs`; replay/SNS replay | Relação token/job/contact/época/finalidade e decisões de supressão precisam de provas de lookup/ausência ou auditoria integral explícita. |
| loaders main/closed/cold, recovery workspace/replay, generation-handover, migration inspect/maintenance-exit | Escolher domínio explicitamente, preservar inspeção V1 somente leitura e reconstruir V2 completo antes de admitir uma geração/reabrir após perda de autoridade. |

Um mapa por hash da linha oferece membership; ele não torna `SELECT WHERE status='queued'` completo. Um índice SQLite adulterado pode omitir candidatos. A enumeração autorizada precisa vir de índice ordenado autenticado com fronteiras e multiplicidades, ou continuar usando validação integral sem alegar AC9.

## Experimento de captura e alternativas

Ensaio local descartável com Node **25.8.1**, dois `DatabaseSync(':memory:')`, `createSession`/`changeset`/`applyChangeset`, tabelas `t(id TEXT PRIMARY KEY,v TEXT)` e `audit` e trigger AFTER INSERT:

| Operação | Changeset | Réplica |
|---|---:|---|
| INSERT PK NULL, incluindo audit PK NULL | 0 bytes | vazia apesar de fonte conter linha |
| INSERT PK não nula, incluindo audit | 32 bytes | linha e audit reproduzidos |
| INSERT OR REPLACE PK não nula já existente | 40 bytes | resultado líquido reproduzido |

Isso **refuta** Session como capturador universal dos dados V1. A contraprova PK NULL foi repetida em `node:22.23.5-bookworm`, com rede desabilitada: Node22.23.5/SQLite3.54.1, uma linha física e changeset de zero bytes. Esse probe não cobre evicção por UNIQUE diferente/colunas geradas/cascatas; a captura alternativa tem testes próprios descritos no relatório de primitivas. Não alterar dados NULL para contornar a lacuna.

Recomendação alinhada ao contrato ADR-019: multiconjunto por valor canônico tipado completo + contador, árvore determinística autenticada e índices ordenados de negócio; captura transacional OLD/NEW comprovada e fence. Restringir SQL runtime e pin schema/política; provar REPLACE, triggers e savepoints antes da integração. Uma árvore esparsa tem profundidade previsível, mas custo de armazenamento por caminho; árvore balanceada reduz tamanho, porém adiciona rotações/canonicalização e superfície de validação. Ambas exigem provas de completude de índices de negócio. Hash acumulativo simples/XOR não oferece essas provas e pode cancelar duplicatas; não é alternativa equivalente.

Alternativa transitória segura: V1 integral em executor isolado, expondo latência e contenção e mantendo AC9 pendente. Mover scan para thread evita parte do atraso de event loop, mas não remove bloqueio de escritor nem custo O(N); não declarar conformidade por esse ajuste. Session pode auxiliar apenas subconjunto comprovado e nunca substituir captura de todas as linhas.

## Pendências para implementação/QA

- [x] Inventário de schema, SQL/aberturas, fanout e leitores; evidência reproduzida em DB transitório.
- [x] Contraprova PK NULL para captura Session comunicada à arquitetura.
- [ ] Serialização e formato dos nós/provas/captura definidos e implementados na versão implantada.
- [ ] Migração cópia V1 autenticada → reconstrução V2 → publicação atômica, com crash/retry/rollback/downgrade.
- [ ] Integração de **todos** os escritores admitidos e leitores de autorização/worker; manter demais fechados explicitamente.
- [ ] Adulteração schema/índice/linha ausente/duplicada, REPLACE evict, generated columns, rollback savepoint e writer externo.
- [ ] Root+journal atômicos, reserve/confirm/reconcile e reabertura real; perdas de fence antes/depois awaits/commit.
- [ ] AC9 medido com sessão, descadastro, webhook, fila e event loop durante lotes e publicação.

As consultas transitórias e a contraprova executaram localmente sem tocar banco operacional, AWS ou destinatários. O incremento seguinte e seus gates são registrados separadamente no relatório de primitivas, sem transformar inventário em prova de integração operacional.
