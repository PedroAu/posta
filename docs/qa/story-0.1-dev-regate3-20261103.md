# Story 0.1 — terceiro gate técnico independente

**Data:** 2026-11-03  
**Veredito:** FAIL  
**Escopo:** testes locais e revisão de compatibilidade do baseline; nenhuma alteração no banco operacional.

## Achado HIGH: índice UNIQUE extra aceito como compatível

`assertBaselineCompatible` verifica se cada índice obrigatório existe, mas não rejeita índices únicos adicionais. Uma constraint adicional pode impedir operações normais do aplicativo, embora o preflight afirme prontidão.

Reprodução em SQLite `:memory:`, carregando `tests/fixtures/legacy-v0.sql` e adicionando `CREATE UNIQUE INDEX unsafe_contact_name ON contacts(tenant,name)`: `inspectDatabase` retornou `readyForMigration: true` e `schemaCompatibility: ok`. Inserir outro contato com mesmo nome e outro email então falhou com `UNIQUE constraint failed: contacts.tenant, contacts.name`. A migration usa a mesma validação, inclusive após aplicar `CREATE TABLE IF NOT EXISTS`, portanto essa diferença não é detectada antes do registro do baseline.

**Correção necessária:** avaliar o conjunto de índices com efeitos de unicidade, não apenas inclusão dos obrigatórios; recusar ou comprovar semanticamente restrições adicionais. Cobrir preflight e `up` com fixture de índice único extra e provar que a alteração é recusada antes de registrar o ledger. Índices adicionais não únicos podem ser tratados separadamente.

## Verificações e limites

- `node --test tests/migrations.test.mjs`: **15/15 PASS**, incluindo regressões para UNIQUE obrigatório ausente, trigger desconhecida, CHECK extra, identidade A/B e symlink, concorrência e rollback. O achado acima não está coberto pela suíte.
- A implementação compara inode de caminhos, mas o próprio desenvolvimento reconhece que `stat` não identifica o descritor SQLite aberto após substituição do arquivo. Não se demonstrou garantia contra todas as corridas de rename; o procedimento exige quiescência do diretório.
- A presente revisão não repetiu os quatro gates completos nem confirma operação no host publicado. Nenhum código, story, ambiente ou banco operacional foi alterado.

## Proveniência SHA-256

- `server/migrations/0001-current-schema.mjs`: `77c68d98f26fef59c6ae9004a4b0899c2d54197a3916c3ca62d884c3a0bd531a`
- `server/migrations/runner.mjs`: `8e618a3e29dc8ddef2fc403c3f9a2f0b0d7d84d4f72255a7cad35cf8e930e4f0`
- `tests/migrations.test.mjs`: `5fd2966d00b7097a86895d1dcdadc181becd2ee9a082d9fe45d3688b6396cbf3`
- `docs/stories/0.1.story.md`: `bc05c00e38806859975f334e7097042b934b9076ee0cc2eab502915a24ffcaa7`
