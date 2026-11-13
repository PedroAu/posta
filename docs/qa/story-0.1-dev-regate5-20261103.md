# Story 0.1 — quinto gate técnico independente

**Data:** 2026-11-03  
**Veredito:** FAIL  
**Escopo:** revisão de código e testes com SQLite temporário/em memória, sem banco operacional ou provedor.

## HIGH — Filtro de objetos SQLite permite índice único adicional

A comparação de objetos em `server/migrations/0001-current-schema.mjs` usa `WHERE name NOT LIKE 'sqlite_%'`. Em SQL, `_` em `LIKE` corresponde a qualquer caractere, e não apenas ao sublinhado literal. Assim, um objeto de aplicação chamado, por exemplo, `sqliteXunsafe` é indevidamente excluído da inspeção. `tableContract` também exige a presença dos índices esperados, mas não rejeita diretamente índices adicionais.

Reprodução em SQLite em memória com `tests/fixtures/legacy-v0.sql`: executar `CREATE UNIQUE INDEX sqliteXunsafe ON contacts(tenant,name)` e depois `inspectDatabase` com os dois gates `false`. Resultado:

```json
{"ready":true,"compatibility":"ok","indexes":["sqliteXunsafe","sqlite_autoindex_contacts_2","sqlite_autoindex_contacts_1"]}
```

O índice adicional impede dois contatos válidos com o mesmo nome e tenant; a migration informa que o schema é compatível. Trata-se da mesma classe de risco do terceiro gate, agora por evasão do filtro dos objetos internos. Corrigir a seleção de objetos internos com comparação literal precisa e validar também que o conjunto de índices efetivo não contém restrições adicionais. Acrescentar testes para nomes com prefixo `sqlite` seguido de caractere diferente de `_`, incluindo índice único e tabela/view extras. Não alterar o banco operacional para testar.

## Resultado das demais verificações

- `node --test tests/migrations.test.mjs`: **17/17 PASS**. O teste de regressão executa `up` e `down` com dados já confirmados no WAL fora do digest protegido; o hardlink com nome diferente é recusado e o symlink para o nome da conexão produz backup contendo o registro.
- A correção anterior de hardlink foi confirmada nesse teste. O preflight, porém, continua com falha na classificação do schema acima; os 17 testes não cobrem o padrão `LIKE`.
- O controle pressupõe quiescência contra substituição/renomeação concorrente do arquivo e diretórios, conforme `docs/migracoes.md`; `stat` não demonstra a identidade do descritor aberto em todos os cenários. Não comprova operação em produção.
- Lint, typecheck, suíte completa e build não foram reexecutados nesta revisão; o executor os reportou na evidência anterior e QA deve executá-los para os bytes finais.

## Hashes dos bytes revisados

| Arquivo | SHA-256 |
| --- | --- |
| `server/migrations/runner.mjs` | `84a691487f89360c5fccacf3e93c88524590fe15c69d4176e94fbafaab914d51` |
| `server/migrations/0001-current-schema.mjs` | `639d15b2fbdabea5987debafebb3db9ede76ee5fd779788e507fe7bf13d7733a` |
| `scripts/db-migrate.mjs` | `f714f117bf314f9a28388523749fe4f9889cfef59b0080c53640672b55054be2` |
| `tests/migrations.test.mjs` | `3ea2d4a4829f3051e57175c8e89fd80884ac9429185b9773eeab437598e5c211` |
| `tests/fixtures/legacy-v0.sql` | `7e931d95f31383a300d5d4034555366e385838a56b3e2e26ac4ab028d4e7ed82` |
| `docs/migracoes.md` | `2bc914bd57b9965c7581d90a5b365803c4ea4897875a8901e8ca94a16f38e5be` |

Sem mudanças em código, story, ambiente ou dados operacionais. Nenhum envio, deploy ou acesso a provedor foi realizado.
