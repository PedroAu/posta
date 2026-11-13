# Story 0.1 — oitavo gate técnico independente

**Data:** 2026-11-03  
**Veredito:** PASS para o escopo local testado, com limites operacionais abaixo  
**Método:** revisão manual e testes em arquivos SQLite temporários; sem acesso à base operacional ou a provedor.

## Resultado

O caso do sétimo gate foi reexecutado pelo teste `schema aplicado 0001 incompatível bloqueia status, preflight, up e down`: após aplicar 0001, uma trigger destrutiva ou índice único extra resulta em `databaseValid=false` e `readyForMigration=false`; `up` e `down` são recusados e a linha do ledger e o contato da fixture permanecem. O teste cobre também os comandos CLI `status` e `preflight`.

O catálogo exige agora `validateSchema` em cada migration. No fluxo de `up`, o schema é validado após cada passo e antes do seguinte; a inspeção valida a última versão aplicada, e o `down` verifica a versão remanescente por meio da inspeção transacional antes do commit. O teste de duas versões exercita `up`, `down` de 0002 e detecção de tabela removida em 0001. O teste também recusa um catálogo sem validador. Os validadores da fixture de duas versões são deliberadamente simples: esta prova confirma a invocação e a sequência, não que futuros validadores cubram todas as suas invariantes.

O controle de checksum continua comparando os bytes locais com o ledger e recusa alterações; como `0001-current-schema.mjs` mudou nesta iteração, qualquer banco de teste com a versão anterior registrada terá divergência e deverá ser investigado ou recriado sem alterar o checksum silenciosamente. Nenhum banco operacional foi inspecionado para inferir sua versão.

## Verificações

- `node --test tests/migrations.test.mjs`: 22/22 PASS, incluindo os testes mencionados, incompatibilidade do ledger, hardlink/WAL, symlink, backup sob lock e falha transacional.
- `npm run lint`, `npm run typecheck`, `npm test` e `npm run build`: exit 0 na execução sequencial atual.
- Revisão manual de leitura de ledger, ordenação e checksums, preflight, backup, bloqueio de escrita e transições `up`/`down`; não foi identificado outro bloqueio demonstrado no escopo desta revisão.

## Limites

- O nome e inode consultados pelo SQLite e pelo filesystem não provam a identidade do descritor após renomeação/substituição concorrente. A documentação exige impedir operacionalmente essa mudança durante a migração. Não foi provada segurança contra essa corrida.
- O digest de estado cobre grupos protegidos selecionados, não todas as tabelas; a cópia integral depende da API de backup SQLite e de apontar para o arquivo e WAL corretos.
- A comparação conservadora do schema pode recusar DDL semanticamente equivalente. A extensão por novas migrations depende da qualidade dos validadores fornecidos e de revisão e testes próprios.
- Este gate não atesta estado, backup, restauração ou compatibilidade da base operacional nem autoriza deploy ou envio. QA formal separado permanece necessário.

## Artefatos revisados

| Arquivo | SHA-256 |
| --- | --- |
| `server/migrations/runner.mjs` | `4dd30b094c31a6455c9fc211bfe657f34b36e47bacc39790eb09899fa28a03fa` |
| `server/migrations/0001-current-schema.mjs` | `0708ce94c1f7465d92bf16ee3642dd9e779a6df0b2fad492d4f03e4df7874c41` |
| `scripts/db-migrate.mjs` | `f714f117bf314f9a28388523749fe4f9889cfef59b0080c53640672b55054be2` |
| `tests/migrations.test.mjs` | `0800127d8cf7ae40634558820f7ff2a6a8c67adf2b19872a190503c91dd18aaf` |
| `tests/fixtures/legacy-v0.sql` | `7e931d95f31383a300d5d4034555366e385838a56b3e2e26ac4ab028d4e7ed82` |
| `docs/migracoes.md` | `070e0a6fd0691c27011f6d371001b40a1234dc2a28ecde4750686b7bce6920ad` |

Nenhum código, story, ambiente, banco operacional ou configuração de envio foi alterado nesta revisão.
