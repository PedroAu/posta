# Story 0.1 — segundo regate técnico independente

- **Data:** 2026-11-03
- **Veredito:** FAIL; status da story não alterado por esta revisão.
- **Escopo:** apenas fixtures sintéticas, SQLite em memória e diretório temporário; nenhum acesso ao banco operacional.

## Achados

### HIGH — REGATE2-001: baseline aceita trigger que invalida o comportamento do schema

`0001-current-schema.mjs` compara colunas, chaves estrangeiras e índices esperados, porém aceita triggers desconhecidos. Reproduzi com a fixture em memória adicionando `AFTER INSERT ON contacts` que apaga a linha recém-inserida. A função `migration.up(db)` aceitou o schema; ao inserir um contato sintético, a contagem da nova linha foi zero. Assim, a checagem de compatibilidade declara aceitável um schema que destrói contatos em operações posteriores. O exemplo é uma demonstração do contrato insuficiente; não há evidência de que o banco operacional contenha essa trigger.

É necessário rejeitar triggers e outras alterações de comportamento não reconhecidas ou validar explicitamente um contrato permitido, incluindo testes negativos. O mesmo raciocínio exige avaliação de CHECKs adicionais incompatíveis, que não são cobertos pelas introspecções atuais.

### MEDIUM — REGATE2-002: preflight declara pronto um schema que `up` recusará

Em fixture em memória, substituí `UNIQUE(tenant,email)` por `CHECK(length(email)>0)` e consultei `inspectDatabase` com ambos os gates desabilitados. O resultado foi `readyForMigration: true`, apesar de a migration corrigida rejeitar esse mesmo schema ao ser executada. A operação mutável recusa e faz rollback; o problema é a prontidão operacional enganosa. O preflight deve incluir a checagem de compatibilidade aplicável ou informar uma prontidão limitada e não afirmar que a migração está pronta.

## Itens do gate anterior

- REGATE-001: o caso específico de UNIQUE ausente agora é recusado, conforme teste negativo automatizado. Isso não comprova compatibilidade com triggers/CHECKs desconhecidos (REGATE2-001).
- REGATE-002: o caso de conexão A/caminho B agora é recusado em `up` e `down`; banco em memória é recusado e alias por symlink é aceito, segundo os testes.
- O código compara `stat` do caminho, não o inode do descritor SQLite aberto. Em reprodução com arquivo renomeado e substituído por outro de mesmo snapshot protegido, a tentativa de escrita terminou com `attempt to write a readonly database` no ambiente local; não consegui demonstrar commit indevido. Isso não prova segurança contra todas as corridas de renomeação ou em outros sistemas/VFS. A restrição operacional documentada de não renomear/substituir o banco é necessária enquanto não houver vínculo forte do descritor.
- O digest protegido não abrange entidades de outros tipos, como segmentos; não deve ser descrito como comparação integral do banco.
- `BEGIN IMMEDIATE` e teste concorrente existente cobrem escrita convencional concorrente; não equivalem a um lock contra renomeação no filesystem.
- Permissões de diretório existente são preservadas e diretório com acesso a grupo/outros é recusado pelo teste de regressão.

## Verificações

- `node --test tests/migrations.test.mjs`: **14/14**, exit 0.
- Prova independente em memória: `triggerSchema=accepted`, `insertedContactPresent=0`, `preflightBadSchemaReady=true`.
- Teste de renomeação descrito acima usou banco sintético temporário e terminou sem commit, com erro SQLite de somente leitura.
- Não reexecutei lint, typecheck, suíte completa ou build nesta revisão; há evidência do executor para esses comandos, mas não é repetição independente.

## Hashes dos arquivos revisados — SHA-256

| Arquivo | SHA-256 |
| --- | --- |
| `server/migrations/runner.mjs` | `ab9c2273255f2d991776af2ca82f9298dfee8058d6ca939cd7baac9bf79f6166` |
| `server/migrations/0001-current-schema.mjs` | `6885c3bc3d0bd785364c72a8ac6b645e2be0ab2b7f05ff2e11c3471107c99408` |
| `tests/migrations.test.mjs` | `9bcc013c069f5d230062f59f308a47cc725473f654b27f80241e6281a343277d` |
| `scripts/db-migrate.mjs` | `f714f117bf314f9a28388523749fe4f9889cfef59b0080c53640672b55054be2` |
| `docs/migracoes.md` | `2aa9e2844fbdf64c88836d789b81445fb1a8dc6a256de11db86968aad619fbb5` |

Não houve alteração de código ou story, envio, deploy, chamada de provedor ou uso do banco operacional. A revisão é local e não comprova estado de produção.
