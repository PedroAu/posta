# Delta de gates da integração local — recorte 4, 04/12/2026

**Base:** `main` `7407304`. A integração do recorte 4 entrou por `1020c28` e `a08107c`; os gates combinados e o QA independente avaliaram o código em `0aa2200`. Os commits seguintes `64a1990` e `ad79a49` integram somente o registro sanitizado e a delimitação editorial do P1. Este delta complementa o [gate anterior](local-integration-gates-20261204.md) de `a662b2e`, sem alterar o manifesto congelado do autor do recorte 4.

| Gate combinado em `0aa2200` | Resultado | Evidência local |
| --- | --- | --- |
| `npm test` (Node 26.14.0) | 2.281 testes; **2.187 PASS, zero falhas, 94 skips**, exit 0 | `/tmp/posta-final-slice4-npm-20261204.log`, SHA-256 `c7d0c048eb3871781b3e40ae668bb715b8cc1b23e81574750051021e8270ba12` |
| `npm run lint`, `npm run typecheck`, `npm run build` | exit 0 separadamente | `/tmp/posta-final-slice4-{lint,typecheck,build}-20261204.log`, SHA-256 respectivos `ac45de9d8a1e233e692c9bc40abea6fb6d2d17ec9d02f671a98f320e098bc271`, `809ef3abe4a6d21938a073d6e19ae7a489347937b99131a3ee1ed12ce36dadb5`, `1a6fd656af1642d7d68c210b85b5b31702e1adaa9441d5f89cb5b83f9ae6b9d4` |
| `npm run validate:port-denylist`; `python3 scripts/build-source-p1-package.py` em modo check | exit 0 separadamente | `/tmp/posta-final-slice4-{port,p1check}-20261204.log`, SHA-256 respectivos `60d3a71a8b2ae27dcbb44a3023094656b59595d478c5c9289a8186cc9d186b08`, `8d407a2d8a9ceae4c934387183a6e10902fa2e9a197d72beb05f8f1eb2b43043` |
| `node --test tests/spool-key-continuity-composition.test.mjs` | 18/18 PASS | `/tmp/posta-slice4-integrated-focused-20261204.log`, SHA-256 `dc8caf74a6ca1b93053e274d3ba21250c3ee09da8b631c12e190a2d4c337d1ba` |

O `npm run test:python` integral anterior executou 793 testes, zero falhas e 93 skips; desde então não houve alteração Python. No worktree do autor, o recorte 4 passou 92 regressões dirigidas e sua suíte Node integral: 2.277 testes/2.183 PASS/zero falhas/94 skips. O QA independente reproduziu 18/18 testes de composição, conferiu 18/18 hashes de arquivos executáveis e 8/8 logs do manifesto do autor, além de revisar CAS, configuração canônica, nove fronteiras SIGKILL e restaurações. Parecer: **PASS para integração local do recorte 4**. A única deriva em relação ao manifesto do autor é a story 1.1.1: o cherry-pick conservou os registros de QA/gates anteriores na resolução de conflito; o manifesto do autor não foi reescrito.

Os testes usam a mesma máquina, origem sintética, locks cooperativos e witness local. Não provam custódia independente Workerd, relógio confiável, resistência a rollback/power loss, contenção do host, ACK externo, entrega ou envio. AC1–7 da Story 1.1.1 e a operação produtiva permanecem abertos. O [P1 real](source-p1-execution-20261204.md) tem QA próprio e continua inelegível para migração.

### File List

- `docs/qa/local-integration-slice4-delta-20261204.md`
- `docs/stories/1.1.1.story.md`
- `docs/estado-do-projeto.md`
