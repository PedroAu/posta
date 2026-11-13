# Story 0.1 — nova revisão técnica independente

- Data: 2026-11-03
- Veredito: **FAIL**
- Escopo: arquivos locais e bancos sintéticos temporários; sem abrir o banco operacional.
- Story observada: `InReview`; esta revisão não altera lifecycle.

## Bloqueios reproduzidos

### HIGH — REGATE-001: baseline aprova schema legado incompatível

`server/migrations/0001-current-schema.mjs` usa `CREATE TABLE IF NOT EXISTS` e `runner.mjs` valida integridade, chaves estrangeiras e histórico, mas não verifica equivalência do schema legado. Em cópia sintética da fixture, substituir `UNIQUE(tenant,email)` da tabela `contacts` por `CHECK(length(email)>0)` e executar `applyUp` retornou `applied: ["0001"]` e `readyForMigration: true`; `PRAGMA index_list(contacts)` mostrou somente o índice da chave primária. Assim a migration certifica como baseline um banco sem a restrição de unicidade essencial, podendo permitir duplicatas. A reprodução não prova que o banco operacional esteja nesse estado.

**Ação:** verificar schema/constraints/índices e divergências do legado antes de registrar baseline, recusar estados desconhecidos e testar schema incompatível e legado compatível; documentar compatibilidade.

### HIGH — REGATE-002: identidade da conexão e do backup não é verificada

As funções exportadas `applyUp`/`applyDown` recebem separadamente `db` e `databasePath`; o lock e as alterações são executados sobre `db`, mas a cópia é feita a partir de `databasePath`. Em reprodução com dois bancos temporários A e B, `applyUp({db: A, databasePath: B, ...})` aplicou `0001` em A e produziu backup contendo B, retornando sucesso. A CLI atual usa o mesmo caminho para ambos; o defeito afeta diretamente chamadas da API exportada e qualquer desacoplamento futuro. O backup não garante recuperação de A.

**Ação:** vincular e verificar a identidade real do arquivo associado à conexão antes de qualquer backup/mutação, inclusive paths canônicos/symlinks; recusar caminhos divergentes. Cobrir `up` e `down` e confirmar ausência de mutação ao recusar.

## Demais verificações

- `node --test tests/migrations.test.mjs`: 12/12, incluindo os testes já existentes de concorrência e permissões; não cobre os dois cenários acima.
- A correção recente recusa diretório de backup acessível a grupo/outros sem alterar seu modo; o teste existente passou.
- O lock `BEGIN IMMEDIATE` antecede o snapshot no código e os testes atuais cobrem escrita concorrente durante a migration para up/down. A validação de identidade segue necessária para que o lock cubra o mesmo banco copiado.
- O snapshot inclui colunas descobertas no schema para grupos essenciais, e os testes negativos existentes cobrem campos críticos, eventos, sessões e metadados.
- A prontidão distingue integridade de fila/gates; CLI de leitura e redaction possuem testes. A igualdade entre ambiente do processo e ambiente efetivo de outro serviço operacional não é comprovada pela leitura do dotenv local.
- Nenhum novo gate formal QA foi emitido. Não reexecutei lint/typecheck/suíte/build neste regate; evidências históricas não substituem execução após futuras correções.

## Hashes dos bytes revisados — SHA-256

| Arquivo | Hash |
| --- | --- |
| `server/migrations/runner.mjs` | `4e8a3805d5bb1e16e54f7d7a0fb92a7fccaccfa7d684c716bb19180f4807f8f0` |
| `server/migrations/0001-current-schema.mjs` | `00da82687fb59229b38696d3f70220781ba4a7af072fb856fdbc3599eb1b67e0` |
| `scripts/db-migrate.mjs` | `f714f117bf314f9a28388523749fe4f9889cfef59b0080c53640672b55054be2` |
| `scripts/backup-sqlite.py` | `f50f573779c753d8cd4fd37d3bf932e6b7820f43253101d2ec159d0ba911f4a5` |
| `tests/migrations.test.mjs` | `6ec0ba4e6cd9e10cfd815f3fcfce3c7665f400bb561c8de7d26b12df10c12f25` |
| `docs/stories/0.1.story.md` | `c0e193304af56110de5f08fad866a68c1c03ff1dbb1a95193fe483f3529b474e` |

**Condição de nova revisão:** corrigir ambos os achados com testes negativos isolados e reexecutar os quatro gates constitucionais. Este parecer é local e não comprova implantação, configuração remota ou operação real.
