# Story 0.1 — quarto gate técnico independente

**Data:** 2026-11-03  
**Veredito:** FAIL  
**Escopo:** código e testes locais, com reprodução em arquivos SQLite temporários; banco operacional não acessado.

## HIGH — hardlink com WAL produz backup desatualizado e migration bem-sucedida

`assertDatabaseIdentity` em `server/migrations/runner.mjs` aceita caminhos que apontam para o mesmo dispositivo/inode. Isso aceita também hardlinks com nomes diferentes. No SQLite em WAL, entretanto, os arquivos WAL e SHM são associados ao nome do caminho, não apenas ao inode do arquivo principal. O processo de backup que abre o segundo nome pode ler outro conjunto de arquivos auxiliares.

Reprodução isolada executada: criar `a.sqlite` a partir da fixture, habilitar WAL, aplicar checkpoint, criar hardlink `b.sqlite`, inserir uma entidade de segmento em A com commit no WAL e chamar `applyUp` com a conexão A e `databasePath` B. Resultado:

```json
{"changed":true,"source":1,"backup":0}
```

Ou seja, o comando aplicou a migration e retornou sucesso, mas o backup não continha a entidade já confirmada. O digest de proteção não inclui entidades de tipo diferente de campanha; por isso não detectou a divergência. A prova não envolve o banco operacional.

**Ação requerida:** vincular backup ao nome canônico efetivo da conexão e rejeitar hardlinks de nomes distintos, preservando aliases por symlink resolvidos para o mesmo caminho, ou adotar mecanismo que capture a própria conexão SQLite com garantia equivalente. Cobrir modo WAL, escrita confirmada antes da migration e dados fora dos grupos protegidos em testes, tanto para `up` quanto para `down`. O digest complementar não substitui garantia de backup integral.

## Demais verificações

- `node --test tests/migrations.test.mjs`: **16/16 PASS**, incluindo rejeição de schema sem UNIQUE, trigger, CHECK, índice extra e conexão A/caminho B, além de testes com symlink, lock e permissão de backup.
- Inspeção do DDL aceita um conjunto conservador de objetos e recusa sintaxe não reconhecida; diferenças semanticamente equivalentes também podem ser recusadas, conforme documentação.
- `BEGIN IMMEDIATE` protege contra escritores SQLite comuns durante snapshot/migration. A documentação explicita que não deve haver renomeação/substituição concorrente do arquivo e que o inode reportado por `stat` não autentica o descritor aberto. Esse limite operacional não resolve o defeito de hardlink acima, que foi reproduzido sem renomeação concorrente.
- Não reexecutei lint, typecheck, suíte completa ou build neste gate; evidências do executor não substituem teste no próximo conjunto de bytes.

## SHA-256 dos bytes revisados

| Arquivo | SHA-256 |
| --- | --- |
| `server/migrations/runner.mjs` | `8e618a3e29dc8ddef2fc403c3f9a2f0b0d7d84d4f72255a7cad35cf8e930e4f0` |
| `server/migrations/0001-current-schema.mjs` | `639d15b2fbdabea5987debafebb3db9ede76ee5fd779788e507fe7bf13d7733a` |
| `scripts/db-migrate.mjs` | `f714f117bf314f9a28388523749fe4f9889cfef59b0080c53640672b55054be2` |
| `scripts/backup-sqlite.py` | `f50f573779c753d8cd4fd37d3bf932e6b7820f43253101d2ec159d0ba911f4a5` |
| `tests/migrations.test.mjs` | `c64acd52cdc610ae129098add4694a4795778de9108fe28bac6a91006f3840d3` |
| `docs/stories/0.1.story.md` | `88957d42b8a820a140be20f2e08cc1b7f660c09d24af40e121bca5ea8ad49d83` |
| `docs/migracoes.md` | `bc51d50a1d232763189f1f0795a82410414353c10767f4cc7ab5601b43aef4fe` |

Sem alterações de código ou story, chamadas externas, envios ou deploy. A revisão não comprova operação real.
