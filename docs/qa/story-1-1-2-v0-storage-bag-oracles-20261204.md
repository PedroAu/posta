# Story 1.1.2 — contraprovas V0 de armazenamento e bags tipados

**Escopo:** laboratório sintético da Story 1.1.2, que permanece `Draft`/NO-GO. A base é a fixture versionada `tests/fixtures/legacy-v0.sql`, o mapa candidato de 53 colunas e o inventário 0018. Nenhum banco do host, staging P1, AWS, conversor, plano selado, seleção ou envio foi acessado.

## Vetores acrescentados

| Matriz | Variação falsa | Oráculo observado | Limite |
| --- | --- | --- | --- |
| V01 | `contacts.consent` recebe texto apesar de declaração `INTEGER`; `users.name` e `jobs.error` recebem BLOB apesar de declaração `TEXT`. | O classificador da fixture retorna `UNKNOWN` e `storage_class_mismatch`; elegibilidade, ACK e envio permanecem falsos. O `NULL` permitido em `jobs.error` conserva a classe histórica. | Verifica classes de armazenamento SQLite na fixture; não valida domínio, semântica ou linhas da origem real. |
| V18 | Duas linhas adicionais falsas de contato, com texto Unicode, delimitadores e NUL, são inseridas em ordens opostas; depois um valor textual muda com contagem igual. | Bags tipados e digests por tabela são iguais nas duas ordens, registram três linhas de contatos e diferem quando os bytes mudam. O resultado contém somente contagem e SHA-256, sem texto ou email. | Não testa retry, IDs de tentativa, destino ou multiplicidade de linhas idênticas; a PK impede duplicata completa nesta tabela. |

O comando `node --test tests/legacy-v0-synthetic-harness.test.mjs` passou **9/9** testes em Node `v26.14.0`. A nova prova não abre a classe V0 para migração: mesmo a fixture exata retorna `migrationSourceEligible:false`, `activationPermitted:false`, `ack:false` e `send:false`. O classificador do harness ainda não decide estados e chaves `meta` por valor; essas regras constam como pendências no contrato de colunas e na matriz adversarial.

Pins locais SHA-256: fixture `7e931d95f31383a300d5d4034555366e385838a56b3e2e26ac4ab028d4e7ed82`, CSV de 53 colunas `c2aafce64cbdb94016c965c89cec2d76c727ac2680c0c628475dd535e6eab10b`, inventário `4b5ad23f381c4e6823c4e708c51346ba438b75cbfdfd7e1c663db9f0b41e9d38` e teste `f4378280b087d69c4aa78c7c1c871bc91e3b8a6a3217ad719c84e2ac36250adb`.

## Próximo gate verificável

Antes de um conversor ou de `Ready`, @architect e @data-engineer precisam fechar o mapa por valor/estado para os 20 campos `D`, o destino das três colunas `H?`, o formato selado de plano/recibo e o baseline sem predecessor autenticado. @po/proprietário ainda precisa decidir o tratamento de credenciais legadas e da evidência histórica. Depois dessas decisões, os oráculos de login/sessão, estados, `meta`, vínculos, concorrência e crash da [matriz V03–V17](story-1-1-2-v0-adversarial-matrix-candidate-20261204.md) podem ser implementados e revisados por @qa. O [match de catálogo P1](source-p1-catalog-local-match-20261204.md) não fornece esses dados ou a autoridade operacional.

## Gates e File List

- Focado: `node --test tests/legacy-v0-synthetic-harness.test.mjs` — 9/9 PASS.
- `npm run lint` — PASS, seis informações sem erro.
- `npm run typecheck` — PASS.
- `npm run build` — PASS.
- `npm test` — PASS: 2.325 testes, 2.201 PASS, 124 skips, zero falhas.
- `git diff --check` — PASS.

Logs locais e SHA-256: lint `434e30a7f28492d97a88b8c14e99f69cdeaf77768382695fb88f462f5fd9dea6`; typecheck `809ef3abe4a6d21938a073d6e19ae7a489347937b99131a3ee1ed12ce36dadb5`; build `a9241c621576705de5d923ab7eb79904f79e2bc4f853a5640d194c93b126cdf3`; test `e30be37e29e32f5141f58a0920e46db682d78448a1d255d6bcc77c98ef38d70f`. Esses gates verificam a árvore local e não exercitam uma transformação V0→0018 ou a fonte P1.

File List: `tests/legacy-v0-synthetic-harness.test.mjs`, este relatório e `docs/stories/1.1.2.story.md`.
