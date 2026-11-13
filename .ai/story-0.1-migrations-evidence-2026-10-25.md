# Evidência local — Story 0.1

## Rework do sétimo regate — 2026-11-03

A última migration aplicada agora fornece validador obrigatório de seu schema resultante; o preflight valida este contrato e a próxima precondição. No `up`, cada passo é validado antes do seguinte; após `down`, valida-se a versão remanescente. Uma migration sem validador é recusada. Novos testes cobrem trigger e índice extras após 0001 em status/preflight/up/down, ausência de validador e catálogo de duas versões com rollback. Testes: migrações 22/22; suite 90/90; lint, typecheck e build PASS. Validador futuro deve ser abrangente; o runner não pode provar a qualidade de um callback arbitrário. A referência de 0001 foi alterada e seu checksum mudou; qualquer banco de teste com ledger anterior deve ser recriado ou analisado, nunca atualizado silenciosamente. Esta evidência exige novo gate independente e não comprova uso em produção.

Hashes: `0001-current-schema.mjs` 0708ce94c1f7465d92bf16ee3642dd9e779a6df0b2fad492d4f03e4df7874c41; `runner.mjs` 4dd30b094c31a6455c9fc211bfe657f34b36e47bacc39790eb09899fa28a03fa; `migrations.test.mjs` 0800127d8cf7ae40634558820f7ff2a6a8c67adf2b19872a190503c91dd18aaf; `docs/migracoes.md` 070e0a6fd0691c27011f6d371001b40a1234dc2a28ecde4750686b7bce6920ad.

## Rework do sexto gate — 2026-11-03

`schema_migrations` é confrontado com uma referência gerada pelo próprio runner antes da leitura de versões: tabela, DDL e objetos associados precisam coincidir exatamente; views, PK ausente, `NOT NULL` ou `CHECK` ausentes, índice extra e trigger extra são recusados. `status`/`preflight` retornam `ledgerCompatibility=incompatible`, `databaseValid=false` e `readyForMigration=false`; `up`/`down` recusam antes de backup ou mutação. Dados duplicados em ledger sem PK também foram exercitados. Metadados de nome, descrição, reversibilidade e timestamp são verificados em relação ao catálogo. O contrato estrito pode rejeitar DDL equivalente e exige investigação manual. Nenhum banco operacional, ambiente ou provedor foi acessado.

Evidências locais nos bytes do rework: 19/19 testes de migração; lint 43 arquivos, typecheck, 87/87 testes e build PASS. SHA-256 `server/migrations/runner.mjs`: `5e25af7e0cb3954c6139e17e36d12ea4e0b95b7479438462ece766b8befdffbc`; `tests/migrations.test.mjs`: `f47f2712e31a8189333cb11335244b7d4f27395dbefc69fe774c9f59ebdb1393`. Isso não é gate independente ou aprovação de implantação. A limitação sobre substituição/renomeação concorrente do arquivo SQLite permanece.

## Rework após quinto regate — 2026-11-03

- O filtro `NOT LIKE 'sqlite_%'` foi removido das três consultas de schema. Apenas índices automáticos sem DDL e com prefixo literal `sqlite_autoindex_` são omitidos da comparação de objetos; eles são verificados pelo contrato de índices, incluindo comparação de multiplicidade. Outros objetos internos são conservadoramente comparados e recusados quando ausentes do baseline.
- Variantes `sqliteXunsafe` e `sqlite1unsafe` para índice único, tabela e view são recusadas em preflight e `up` antes do backup. Banco novo, fixture legítima com autoíndices e WAL continuam cobertos por testes existentes.
- Auditoria de `LIKE` em `server/migrations/` e `scripts/db-migrate.mjs`: nenhuma ocorrência remanescente.
- Gates atuais: `npm run lint`, `npm run typecheck`, `npm test` (85/85, `externalSends=0`) e `npm run build`: PASS; 17/17 testes de migração dentro da suíte.
- SHA-256 atual: baseline `187077cd5de6be8c5ce130a079c831f3af545c1c0ae392bca77d341ee6c21bc3`; runner `84a691487f89360c5fccacf3e93c88524590fe15c69d4176e94fbafaab914d51`; testes `1d07673d95f319d2518de5e5bf5a6a03eef99256d1c46cd715be9ba234e273e3`. Hashes históricos abaixo não validam os novos bytes.
- Revisão independente pendente. Continua necessária quiescência contra renomeação/substituição concorrente do arquivo SQLite; nenhuma garantia nova é atribuída a essa condição.

## Rework quarto regate — 2026-11-03

O mesmo inode pode ter nomes hardlink diferentes, com WALs distintos; `assertDatabaseIdentity` exige agora igualdade dos caminhos canônicos e do par dispositivo/inode. A cópia usa o caminho canônico efetivo da conexão; symlink para esse caminho é aceito. Teste temporário em WAL com autocheckpoint desativado insere segmento (fora do digest protegido), recusa hardlink distinto e comprova que backup por symlink contém o segmento, para `up` e `down`. A correção não elimina a necessidade de impedir renomeação/substituição concorrente; `stat` de um caminho não prova identidade do descritor já aberto, e o digest de grupos não verifica todas as tabelas.

Reexecutados: migrações 17/17, lint 43 arquivos, typecheck, testes 85/85 com `externalSends=0`, build — todos exit 0. Sem acesso à base operacional, provedores, gates ou envios. O resultado aguarda regate independente e QA. Hashes pós-rework: `runner.mjs` `84a691487f89360c5fccacf3e93c88524590fe15c69d4176e94fbafaab914d51`; `migrations.test.mjs` `3ea2d4a4829f3051e57175c8e89fd80884ac9429185b9773eeab437598e5c211`; `docs/migracoes.md` `2bc914bd57b9965c7581d90a5b365803c4ea4897875a8901e8ca94a16f38e5be`. Os hashes históricos abaixo não representam estes bytes.

## Rework terceiro regate — 2026-11-03

DDL de objetos legados é comparado de forma conservadora com o schema de referência. São recusados objetos adicionais, inclusive índices UNIQUE e não UNIQUE, índices parciais e views, ou divergências no DDL (incluindo collation, ON CONFLICT, FKs e ordem de índices), antes de backup ou ledger. Testes cobrem essas classes, banco vazio e fixture legada, além de trigger e CHECK. Variações semanticamente equivalentes de DDL podem ser rejeitadas; não há certificação da base operacional. A comparação de inode continua dependente de quiescência de rename/substituição no diretório, pois não verifica o descritor SQLite aberto.

Nos bytes atuais: 16/16 testes de migração, 84/84 testes completos, lint, typecheck e build passaram. Hashes SHA-256: baseline `639d15b2fbdabea5987debafebb3db9ede76ee5fd779788e507fe7bf13d7733a`; runner `8e618a3e29dc8ddef2fc403c3f9a2f0b0d7d84d4f72255a7cad35cf8e930e4f0`; testes `c64acd52cdc610ae129098add4694a4795778de9108fe28bac6a91006f3840d3`; guia `bc51d50a1d232763189f1f0795a82410414353c10767f4cc7ab5601b43aef4fe`. Revisão independente e QA ainda pendentes; hashes anteriores são históricos.

## Rework REGATE2 — 2026-11-03

O baseline verifica o contrato de tabelas existentes antes de alterações, rejeita triggers e cláusulas CHECK não reconhecidas e repete a verificação após criar tabelas. `inspectDatabase` incorpora o preflight das migrations pendentes, informa `schemaCompatibility` e mantém `readyForMigration=false` para schema incompatível. As provas em fixture cobrem ausência de UNIQUE, trigger destrutiva e CHECK extra; não há backup, ledger nem alteração de contato nos cenários recusados. A verificação textual de CHECK é conservadora, e contratos de extensões não são totalmente certificados. O limite de identidade do descritor em renomeações continua aplicável; não existe garantia contra substituição do arquivo durante operação.

Execuções: migrations 15/15; lint 43 arquivos, typecheck, testes 83/83 com `externalSends=0` e build PASS. Hashes SHA-256: runner `8e618a3e29dc8ddef2fc403c3f9a2f0b0d7d84d4f72255a7cad35cf8e930e4f0`; baseline `77c68d98f26fef59c6ae9004a4b0899c2d54197a3916c3ca62d884c3a0bd531a`; testes `5fd2966d00b7097a86895d1dcdadc181becd2ee9a082d9fe45d3688b6396cbf3`; documentação `da9755dd5c8542da34387bb8e3af158ca7acad6f90c65fee1ee83eb9ba941d05`. Esses hashes substituem os históricos abaixo para revisão independente. Nenhuma base operacional ou ambiente foi aberto ou modificado.

## Rework do regate técnico em 2026-11-03

REGATE-001: baseline compara o contrato estrutural das tabelas, FKs e índices obrigatórios com schema de referência e desfaz transação diante de unicidade incompatível. REGATE-002: `up/down` comparam dispositivo/inode da conexão com o arquivo informado e rejeitam memória/caminhos divergentes; comparam novamente identidade e digest protegido após backup sob lock. Testes incluem bancos A/B, memória, alias por symlink e fixture sem UNIQUE. A identidade de um descritor se o caminho for substituído antes da checagem não é comprovada por `stat`: a operação exige diretório protegido de renomeações concorrentes. 14/14 testes específicos, 82/82 testes totais, lint, typecheck e build PASS; revisão independente ainda necessária. SHA-256: runner `ab9c2273255f2d991776af2ca82f9298dfee8058d6ca939cd7baac9bf79f6166`; baseline `6885c3bc3d0bd785364c72a8ac6b645e2be0ab2b7f05ff2e11c3471107c99408`; testes `9bcc013c069f5d230062f59f308a47cc725473f654b27f80241e6281a343277d`.

## Reavaliação parcial de 2026-11-03

Na revisão foi identificada e corrigida a alteração incondicional de permissões de um diretório de backup existente. O fluxo agora exige diretório privado e recusa um diretório exposto sem alterar seu modo. Teste isolado de regressão passou; testes de migração 12/12, lint, typecheck, suíte completa e build passaram. Essa alteração posterior invalida os hashes de `runner.mjs` e `tests/migrations.test.mjs` da tabela histórica abaixo. O gate independente @dev e o QA final continuam pendentes para os novos bytes; não se deve tratar esta nota como aprovação da story.

- **Data:** 2026-10-25
- **Escopo:** migrations SQLite versionadas e preflight operacional por CLI
- **Ambiente:** exclusivamente local; fixtures temporárias/sanitizadas
- **Status desta evidência:** rework DEV-GATE-001..004 concluído e candidato a nova revisão independente

## Resultado por critério

| AC | Resultado | Evidência |
| --- | --- | --- |
| 1 | PASS | Catálogo ordenado em `server/migrations/`; ledger `schema_migrations` com ID, nome, checksum, UTC, reversibilidade e descrição; banco vazio e legado migrados para `0001`. |
| 2 | PASS | `scripts/db-migrate.mjs` oferece `status`, `preflight`, `up` e `down`; exige `--db`; separa `databaseValid` de `readyForMigration`; fila ativa e gates enabled/unset/invalid bloqueiam mutação. `dotenv/config` alinha a leitura ao runtime sem alterar gates. |
| 3 | PASS | `BEGIN IMMEDIATE` é adquirido antes do snapshot e mantido até commit/rollback. Backup SQLite consistente e manifesto `0600` registram origem/destino, UTC, bytes, SHA-256, versão anterior, integridade, oito contagens e digest protegido; testes concorrentes cobrem `up` e `down`. |
| 4 | PASS | Fixture `legacy-v0.sql` contém dados sintéticos para os oito grupos, sessions e meta. O snapshot schema-aware inclui todas as colunas, agrega provider_events a feedback e registra sessions/meta somente por contagem/digest. Testes negativos mutam individualmente cada coluna protegida descoberta no schema e detectam divergência. |
| 5 | PASS | Segundo `up` retorna `changed=false`, não cria backup, não repete migration e preserva o snapshot dos oito grupos. |
| 6 | PASS | Nenhum import de provider; suíte completa registra `externalSends=0`; hashes de `.env*` e gates preservados. |
| 7 | PASS | `down` pré-valida todos os alvos; `0001` irreversível é recusada antes de backup/transação com orientação de correção forward; migration de teste reversível retorna atomicamente. |
| 8 | PASS | `docs/migracoes.md` documenta comandos, matriz de compatibilidade, lock/snapshot, prontidão operacional, política de credenciais/sessões, redaction de paths, rollback e limites; índices/guias foram atualizados. |

## Testes específicos

`node --test tests/migrations.test.mjs`: **11/11 PASS** em aproximadamente 1,66 s.

Casos cobertos:

1. banco vazio e banco legado;
2. manifesto, SHA-256, integridade e permissões privadas;
3. `status`/`preflight` somente leitura, sem vazamento de segredo e com `databaseValid` separado de `readyForMigration`;
4. entry point `up` e recusa de `down` irreversível;
5. checksum divergente;
6. falha parcial com rollback do schema e do ledger;
7. falha antes do backup/manifesto;
8. rollback reversível e preservação dos oito grupos;
9. snapshot schema-aware e testes negativos de password, conteúdo de jobs, eventos, sessões e credenciais;
10. fila ativa, gates enabled/unset/invalid e precedência ambiente/`.env` fail-closed;
11. concorrência determinística com lock cobrindo snapshot e migration em `up`/`down`;
12. redaction de paths absolutos na saída e em erros;
13. fixture sanitizada sob `example.invalid`.

Todos os diretórios, bancos, backups e manifestos criados pelos testes ficaram sob diretórios temporários do sistema e foram removidos no `finally`.

## Gates constitucionais nos bytes finais

| Gate | Resultado |
| --- | --- |
| `npm run lint` | PASS; Biome verificou 43 arquivos; nenhum fix |
| `npm run typecheck` | PASS; `tsc -p tsconfig.quality.json --noEmit` |
| `npm test` | PASS; 79/79; `externalSends=0` |
| `npm run build` | PASS; TypeScript + Vite 7.3.7; 1.594 módulos transformados |

CodeRabbit está desabilitado em `.aiox-core/core-config.yaml`; foi feita revisão manual focada em transação, checksum, paths explícitos, backup, segredos, reversibilidade, imports e isolamento.

## Integridade e limites operacionais

| Alvo preservado | SHA-256 final | Resultado |
| --- | --- | --- |
| `data/posta.sqlite` | `b4a5305fd0f2f170785a572e0293c3a845a18b2ba96d50224646c6cfec9059d9` | Igual ao baseline; não aberto pela implementação/testes |
| `.env` | `2bc17a37199c3db2ffd694e8708232fe73f0bcf744be906d5bae60b12bb69d3f` | Igual ao baseline; `SEND_ENABLED=false`; `TEST_SEND_ENABLED` ausente permanece ausente |
| `.env.example` | `f986ff072b26164fec8f692f89788708e7e324587564b1cfc5c0e758e63f1333` | Igual ao baseline; ambos os gates documentados como false |

Nenhum `migration-backups/`, manifesto ou fixture temporária ficou no workspace. Git permanece em `main`, sem remote e sem commit. Nenhuma rede, CI, deploy, provedor, worker, base operacional ou mensagem externa foi usada.

## Hashes dos artefatos centrais

| Artefato | SHA-256 |
| --- | --- |
| `server/migrations/0001-current-schema.mjs` | `00da82687fb59229b38696d3f70220781ba4a7af072fb856fdbc3599eb1b67e0` |
| `server/migrations/runner.mjs` | `2d43d92b70f53413ca125332befd1ad82288fe49a07d6514790f652d9c6ebd0b` |
| `scripts/db-migrate.mjs` | `f714f117bf314f9a28388523749fe4f9889cfef59b0080c53640672b55054be2` |
| `tests/fixtures/legacy-v0.sql` | `7e931d95f31383a300d5d4034555366e385838a56b3e2e26ac4ab028d4e7ed82` |
| `tests/migrations.test.mjs` | `9f71769d2fb92e3997a66210d9497527285731b53532742aff34fc0866ef66f2` |
| `docs/migracoes.md` | `a75e95772c77f972fd58ab2b770fea123db4c094a8aeeec5403921e65bd94348` |

Os hashes acima foram calculados antes de materializar esta evidência e não incluem futuras alterações de QA.

## DoD e checklists DBA

- [x] Requisitos funcionais e AC1–AC8 implementados.
- [x] Estrutura, stack Node ESM/SQLite, segurança básica e tratamento de erros preservados.
- [x] Testes unitários/integração e regressão completa passam.
- [x] CLI exercitada manualmente pelos testes de processo; UI é N/A nesta story CLI-first.
- [x] Edge cases de ausência de caminho, checksum, backup, falha parcial, idempotência, irreversibilidade, concorrência, fila/gates e redaction de paths cobertos.
- [x] Nenhuma dependência ou variável de ambiente nova.
- [x] Documentação técnica e índice atualizados.
- [x] Predeploy DBA aplicável à fixture: migration testada, ordenada, não destrutiva, sem segredo, com snapshot e rollback documentados.
- [x] Rollback DBA aplicável à fixture: alvo reversível revisado, transação executada e estado essencial/integridade confirmados.
- [N/A] Deploy/produção, RLS, stakeholder notification e manutenção: fora do escopo e não executados.

**Conclusão do desenvolvedor:** as quatro causas do FAIL independente foram corrigidas e a story está pronta para nova execução do quality gate `@dev` e QA posterior. Este resultado prova somente implementação e verificação local.
