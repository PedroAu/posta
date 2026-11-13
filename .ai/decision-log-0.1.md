# Decision Log: Story 0.1

**Generated:** 2026-10-26T00:03:05.742Z
**Agent:** data-engineer
**Mode:** Yolo (Autonomous Development)
**Story:** docs/stories/0.1.story.md
**Rollback:** remoção seletiva dos arquivos criados e reversão manual dos trechos listados; não há commit-base local

---

## Context

**Story Implementation:** 0.1
**Execution Time:** 0s
**Status:** completed
**Started:** 2026-10-26T00:03:05.722Z
**Completed:** 2026-10-26T00:03:05.741Z

**Files Modified:** 14 files
**Tests Run:** 5 gates/comandos
**Decisions Made:** 6 autonomous decisions

---

## Decisions Made

### Decision 1: Usar catálogo ESM ordenado com checksum dos bytes e ledger schema_migrations

**Timestamp:** 2026-10-26T00:03:05.741Z

**Type:** architecture

**Priority:** high

**Reason:** Preserva o stack Node/SQLite existente e detecta drift antes de mutar

**Alternatives Considered:**
- Framework externo de migrations
- SQL avulso sem ledger

---

### Decision 2: Proteger o snapshot e a migration com o mesmo lock de escritor

**Timestamp:** 2026-10-26T00:03:05.741Z

**Type:** architecture

**Priority:** high

**Reason:** `BEGIN IMMEDIATE` antes do snapshot elimina a janela de escrita; o lock é mantido durante backup, manifesto, migration e commit/rollback

**Alternatives Considered:**
- Backup antes de adquirir lock de escrita
- Cópia simples do arquivo
- Backup somente após migration

---

### Decision 3: Manter o baseline 0001 irreversível e exigir correção forward

**Timestamp:** 2026-10-26T00:03:05.741Z

**Type:** algorithm

**Priority:** high

**Reason:** Derrubar o schema atual destruiria dados; rollback só é seguro quando explicitamente implementado

**Alternatives Considered:**
- DROP de todas as tabelas
- Rollback implícito por snapshot

### Decision 4: Tornar a evidência schema-aware sem expor sessões ou credenciais

**Timestamp:** 2026-10-25 (rework do gate)

**Type:** security

**Priority:** high

**Reason:** Todas as colunas persistidas relevantes precisam participar da comparação; sessions e meta entram apenas por contagem/digest, sem chaves, tokens ou valores na evidência

**Alternatives Considered:**
- Manter projeções manuais parciais
- Excluir sessões e metadados do estado protegido

### Decision 5: Separar validade do banco de prontidão operacional fail-closed

**Timestamp:** 2026-10-25 (rework do gate)

**Type:** architecture

**Priority:** high

**Reason:** Integridade estrutural não implica janela segura; fila deve estar vazia e ambos os gates explicitamente desabilitados antes de qualquer mutação

**Alternatives Considered:**
- Manter um único sinal `ready`
- Apenas alertar sobre fila/gates sem bloquear

### Decision 6: Restringir paths absolutos ao manifesto privado

**Timestamp:** 2026-10-25 (rework do gate)

**Type:** security

**Priority:** medium

**Reason:** Console e API pública não precisam revelar layout local; o manifesto `0600` conserva paths completos para recuperação

**Alternatives Considered:**
- Expor o manifesto completo no retorno do runner
- Redigir somente a saída da CLI

---



---

## Rationale & Alternatives

The decisions above were made autonomously during yolo mode development. Each decision includes:
- The specific choice made (Decision)
- Why that choice was optimal (Reason)
- What other options were considered (Alternatives)
- Classification by type and priority (AC7)

---

## Implementation Changes

### Files Modified

- `server/migrations/0001-current-schema.mjs` (created)
- `server/migrations/runner.mjs` (created)
- `scripts/db-migrate.mjs` (created)
- `tests/fixtures/legacy-v0.sql` (created)
- `tests/migrations.test.mjs` (created)
- `server/db.mjs` (modified)
- `package.json` (modified)
- `docs/migracoes.md` (created)
- `docs/desenvolvimento.md` (modified)
- `docs/README.md` (modified)
- `.ai/story-0.1-migrations-evidence-2026-10-25.md` (created)


### Test Results

- ✅ PASS: `tests/migrations.test.mjs` (11/11; aproximadamente 1,66s)
- ✅ PASS: `npm run lint` (43 arquivos; aproximadamente 0,4s)
- ✅ PASS: `npm run typecheck` (aproximadamente 1,7s)
- ✅ PASS: `npm test` (79/79; `externalSends=0`; aproximadamente 2,7s)
- ✅ PASS: `npm run build` (1.594 módulos; aproximadamente 2,6s)


---

## Consequences & Rollback

### Rollback Instructions

If you need to undo these changes:

Não existe `HEAD` ou commit-base neste repositório local. Não use `git reset`/`git checkout` com revisão desconhecida. O retorno seguro exige remover somente os arquivos criados nesta story e reverter manualmente os trechos identificados em `server/db.mjs`, `package.json`, `docs/desenvolvimento.md` e `docs/README.md`, preservando todo trabalho paralelo.

### Affected Files

- server/migrations/0001-current-schema.mjs
- server/migrations/runner.mjs
- scripts/db-migrate.mjs
- tests/fixtures/legacy-v0.sql
- tests/migrations.test.mjs
- server/db.mjs
- package.json
- docs/migracoes.md
- docs/desenvolvimento.md
- docs/README.md
- .ai/story-0.1-migrations-evidence-2026-10-25.md


### Performance Impact


- Agent Load Time: 2ms
- Task Execution Time: 19ms
- Logging Overhead: Minimal (async, non-blocking)


---

*This is an Architecture Decision Record (ADR) auto-generated by AIOX Decision Logging System*
*Story 6.1.2.6.2 - Decision Log Automation Infrastructure*
