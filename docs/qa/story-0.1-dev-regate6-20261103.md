# Story 0.1 — sexto gate técnico independente

**Data:** 2026-11-03  
**Veredito:** FAIL  
**Escopo:** revisão manual e reproduções em SQLite em memória e arquivos temporários, sem banco operacional ou provedor.

## HIGH — Ledger de migrações pré-existente sem restrições é aceito

`assertBaselineCompatible` ignora qualquer objeto que seja tabela com o nome `schema_migrations`, enquanto `ensureLedger` apenas verifica sua existência. `readAppliedMigrations` seleciona as colunas sem verificar o contrato do ledger. Consequentemente, um banco legado com uma tabela preexistente contendo as colunas esperadas mas sem chave primária, `NOT NULL` ou `CHECK` é anunciado como pronto e migrado. Isso compromete a integridade e unicidade do histórico versionado exigido no AC1; é um caso de falha estrutural distinto dos índices das tabelas de negócio anteriormente testados.

Reprodução em banco temporário, criado com `CURRENT_SCHEMA_SQL`, seguida de `CREATE TABLE schema_migrations(id TEXT,name TEXT,checksum TEXT,applied_at TEXT,reversible INTEGER,description TEXT)`: com gates falsos, `inspectDatabase` reporta `databaseValid=true` e `readyForMigration=true`; `applyUp` retorna `changed=true` e `readyForMigration=true`. Após inserir uma segunda cópia da linha do ledger, a contagem para `0001` é **2**, demonstrando a ausência de unicidade. A migração não verificou nem corrigiu a tabela indevidamente aceita.

**Correção recomendada:** verificar o DDL e as restrições do ledger canônico antes de ler, aceitar ou alterar seu conteúdo, tanto para ledger vazio quanto preenchido; recusar estruturas incompatíveis antes de backup/mutação. Testar ausência de PK, nulidade, `CHECK` de reversibilidade, índices/triggers extras e ledger correto, em `status`/`preflight`, `up` e `down` conforme aplicável. O ledger deve continuar excluído da comparação do baseline de negócio somente depois de ter sido validado separadamente.

## Verificações positivas

- O caso do gate 5 `CREATE UNIQUE INDEX sqliteXunsafe ON contacts(tenant,name)` foi reproduzido em memória: `databaseValid=false`, `readyForMigration=false`, objeto desconhecido identificado. O filtro anterior não foi encontrado na implementação atual.
- Reexecução direcionada: `node --test --test-name-pattern='schema legado|contrato|hardlink' tests/migrations.test.mjs`: **2/2 PASS**, cobrindo unicidade ausente e hardlink/WAL/symlink. O padrão selecionou dois testes; não é uma execução da suíte completa.
- A verificação do arquivo por caminho/inode continua condicionada à quiescência de renomeações/substituições, conforme documentação; não demonstra identidade do descritor em toda corrida possível.
- Os quatro gates globais e a suíte completa não foram repetidos nesta revisão; as evidências do executor devem ser revalidadas pelo QA nos bytes finais.

## Hashes dos arquivos revisados

| Arquivo | SHA-256 |
| --- | --- |
| `server/migrations/runner.mjs` | `84a691487f89360c5fccacf3e93c88524590fe15c69d4176e94fbafaab914d51` |
| `server/migrations/0001-current-schema.mjs` | `187077cd5de6be8c5ce130a079c831f3af545c1c0ae392bca77d341ee6c21bc3` |
| `scripts/db-migrate.mjs` | `f714f117bf314f9a28388523749fe4f9889cfef59b0080c53640672b55054be2` |
| `tests/migrations.test.mjs` | `1d07673d95f319d2518de5e5bf5a6a03eef99256d1c46cd715be9ba234e273e3` |
| `tests/fixtures/legacy-v0.sql` | `7e931d95f31383a300d5d4034555366e385838a56b3e2e26ac4ab028d4e7ed82` |
| `docs/migracoes.md` | `2bc914bd57b9965c7581d90a5b365803c4ea4897875a8901e8ca94a16f38e5be` |

Nenhum código, story, ambiente ou banco operacional foi alterado. Nenhum envio, deploy ou acesso a provedor ocorreu.
