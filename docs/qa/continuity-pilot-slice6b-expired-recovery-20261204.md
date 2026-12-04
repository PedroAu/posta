# Story 1.1.1 — recorte 6b, recuperação após expiração do comando

Data: 04/12/2026. Base `1077f62`; worktree isolada `codex/posta-111-continuity-crash-20261204`. Escopo: somente fixture sintética de processos, sem mudar engine, runtime ou wire produtivos. A Story 1.1.1 permanece `InProgress`; AC3/6 completos, mãe 1.1, AWS, ACK e envio permanecem abertos.

## Cenário e oráculos

O teste faz bootstrap e confirma a revisão 2 em três arquivos SQLite sintéticos. Um owner em processo separado reserva um avanço e morre por `SIGKILL` no ponto `after-reserve`: a tentativa original fica `PENDING_ADVANCE`, sem efeito novo na origem e com apenas o comando bootstrap no witness. Um **novo** processo abre os mesmos arquivos/lock com o relógio da fixture avançado em 120 segundos, além dos 60 segundos de validade do comando de origem. Ele chama somente `reconcile(attemptId)` para a tentativa reservada, sem nova autorização, nonce ou reserva. Resultado `COMMITTED`, revisão 4, um RESULT, um efeito de avanço na origem e um comando adicional no witness. O RESULT vincula o fence de recuperação ao scope do owner morto. A segunda reconciliação da mesma tentativa classifica `EXACT_REPLAY` sem efeitos adicionais; os oito gates de capability continuam falsos.

O deslocamento de relógio existe apenas no driver `tests/helpers/synthetic-continuity-composition-process.mjs`, requer `NODE_ENV=test`, `POSTA_TEST_SLICE=1`, ausência de `AWS_LAMBDA_FUNCTION_NAME` e valor fixo de 120.000 ms. Não altera o relógio da composição ou a assinatura do comando via API pública. `Date.now` do filho avança; o tempo monotônico real do processo continua real. O ensaio não simula passagem do tempo na autoridade externa nem prova disponibilidade de consulta histórica fora do laboratório.

Este recorte acrescenta à matriz do [slice6a](continuity-pilot-slice6a-20261204.md) a fronteira **reserva persistida → expiração original → recuperação em processo novo**. Ele prova unicidade de efeitos neste interleaving cooperativo local; não prova exclusão de escritores externos, chamada Workerd em voo, power loss, custódia independente, restauro conjunto ou continuidade atual de uma autoridade real. Nenhuma interface produtiva de recuperação foi selecionada.

## Verificação

Node `v26.14.0`, SQLite da runtime Node. Comando dirigido: `node --test --test-name-pattern='expired original command after owner crash' tests/spool-key-continuity-composition.test.mjs` — **1/1 PASS**, zero skips/falhas. Composição, recovery, observação e lock: `node --test tests/spool-key-continuity-composition.test.mjs tests/spool-key-continuity-recovery.test.mjs tests/operational-spool-key-continuity.test.mjs tests/cooperative-global-lock.test.mjs tests/experimental-local-serial-arbiter.test.mjs` — **58/58 PASS**, zero skips/falhas. `npm run lint` PASS com seis infos preexistentes; `npm run typecheck` PASS; `npm test` **2.352 testes, 2.206 PASS, 146 skips, zero falhas**; `npm run build` PASS; `git diff --check` PASS.

SHA-256 dos dois arquivos executáveis do recorte: `tests/helpers/synthetic-continuity-composition-process.mjs` = `1204dfd0e5366f61be3d91364003df21f32f6234bc3e319bd61fdc35f9003f10`; `tests/spool-key-continuity-composition.test.mjs` = `c9854bf1df5f8ab61a07ba69aeed03369a6e475cb55cb3be6320caadc4e435e4`. Logs locais não entram no commit: `/tmp/posta-111-slice6b-lint-20261204.log` SHA `4965e4c7f76fd6d90e723ef1d33f21887e9571a33e497351d37d3670e563641a`, `/tmp/posta-111-slice6b-npm-test-20261204.log` SHA `6994fcc6ad4a031aa4e8a8a7215efb6d17203bb7f363fb3e043de34b4cd54880`, `/tmp/posta-111-slice6b-build-20261204.log` SHA `b189a6eb012ae34d3f094738187c016321b373395c7d44633186a8d4bfc7dd4f`.

### File List

- `tests/helpers/synthetic-continuity-composition-process.mjs`
- `tests/spool-key-continuity-composition.test.mjs`
- `docs/qa/continuity-pilot-slice6b-expired-recovery-20261204.md`
- `docs/stories/1.1.1.story.md`
