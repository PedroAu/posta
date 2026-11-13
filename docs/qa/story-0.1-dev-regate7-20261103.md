# Story 0.1 — sétimo gate técnico independente

**Data:** 2026-11-03  
**Veredito:** FAIL  
**Escopo:** revisão manual e testes em bancos temporários; não se acessou banco operacional nem provedor.

## HIGH — Preflight deixa de verificar o schema de negócio após o baseline

`inspectDatabase` executa `preflight` somente para migrations pendentes. Uma vez registrado o baseline `0001`, não há mais qualquer chamada a `assertBaselineCompatible` quando o catálogo possui apenas essa versão. Portanto, um banco já migrado pode sofrer alteração estrutural que muda o comportamento de negócio e continuar anunciado como válido e pronto para migrar.

Reprodução isolada: criar banco temporário vazio; executar `applyUp` com os dois gates `false`; criar `CREATE TRIGGER dangerous AFTER INSERT ON contacts BEGIN DELETE FROM contacts WHERE id=NEW.id; END`; executar `inspectDatabase`. Resultado observado:

```json
{"databaseValid":true,"readyForMigration":true,"schemaCompatibility":"ok","pending":[]}
```

A mesma verificação é utilizada antes de `up` e `down`. Futuras migrations sem uma validação própria do schema anterior poderão receber a mesma avaliação positiva. Esse resultado é materialmente diferente do teste de trigger em banco legado com `0001` pendente e fragiliza o preflight de AC2 e a proteção do schema ao evoluir.

**Correção recomendada:** validar o contrato do schema correspondente à versão atualmente aplicada, independentemente de migrations pendentes. Definir explicitamente como versões posteriores mudam seu contrato; não aplicar cegamente o schema de `0001` a versões futuras. Cobrir alteração indevida após baseline, trigger e índice extras, além de migração posterior válida, assegurando que `status`/`preflight` indicam incompatibilidade e mutações sejam recusadas antes do backup.

## Verificações positivas

- `node --test tests/migrations.test.mjs`: **19/19 PASS**, incluindo ledger sem PK, nulidade, CHECK, índices/triggers extras, ledger canônico e metadados divergentes. Isso reproduz o caso do sexto gate e confirma que é recusado.
- Os testes existentes também cobrem divergência de banco, hardlink/WAL, symlink, snapshot e concorrência no escopo registrado.
- Não reexecutei lint, typecheck, suíte completa ou build nesta revisão; seus resultados anteriores não substituem QA nos bytes finais.
- O código documenta que renomeação/substituição concorrente do arquivo deve ser impedida operacionalmente; a identidade do descritor não é garantida contra essa corrida.

## Arquivos examinados

| Arquivo | SHA-256 |
| --- | --- |
| `server/migrations/runner.mjs` | `5e25af7e0cb3954c6139e17e36d12ea4e0b95b7479438462ece766b8befdffbc` |
| `server/migrations/0001-current-schema.mjs` | `187077cd5de6be8c5ce130a079c831f3af545c1c0ae392bca77d341ee6c21bc3` |
| `scripts/db-migrate.mjs` | `f714f117bf314f9a28388523749fe4f9889cfef59b0080c53640672b55054be2` |
| `tests/migrations.test.mjs` | `f47f2712e31a8189333cb11335244b7d4f27395dbefc69fe774c9f59ebdb1393` |
| `docs/stories/0.1.story.md` | `6b43bbc8a4fd4efe024f1a7c292c07bbd4966b72c0b9a0b4353e2f55ba6aea04` |

Nenhum código, story, ambiente ou banco operacional foi alterado. Nenhum envio, deploy, provedor ou acesso remoto foi realizado.
