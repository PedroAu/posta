# Integração local — continuidade 6b e handoff V5

**Data:** 04/12/2026. **Branch:** `codex/posta-final-local-integration-20261203`. **Head dos gates:** `ba79c03`. Os commits locais `17cd74e`/`66e198c` (Story 1.1.1, desenvolvimento/QA) e `5d14ad1`/`ba79c03` (Story 0.2.1, desenvolvimento/QA) foram integrados sem conflitos sobre `1077f62`. Nenhum push, AWS, deploy, banco real ou envio foi executado.

## Recortes verificados

- A [continuidade 6b](continuity-pilot-slice6b-expired-recovery-20261204.md) mata o owner sintético após reservar uma tentativa PENDING e reconcilia o mesmo `attemptId` em processo novo com relógio de teste +120s, sem nova reserva ou efeito duplicado. [QA](story-1-1-1-slice6b-qa-review-20261204.md) deu GO apenas à fixture local e acrescentou negativos do guard de relógio.
- O [handoff V5](story-0-2-1-v5-original-pair-handoff-slice-20261204.md) transfere A29/A30 do par original ao monitor em um escopo de falha. O fechamento recíproco revoga monitor/par e tenta fechar cada FD mesmo se outro `close()` falhar. [QA](story-0-2-1-v5-original-pair-handoff-qa-review-20261204.md) deu GO somente à contenção local e acrescentou três contraprovas de falha/resíduos.

| Gate na integração | Resultado | SHA-256 do log local |
| --- | --- | --- |
| Python Linux focal: handoff, QA, peers, V5 wire, inventário e coletor | 54/54 PASS, zero skips | `8ca236336ba007396eec8180182da19db047d73cdb4a2bd1819e490c402766b8` |
| Node focal: continuidade, QA, recovery e lock | 39/39 PASS | `3a148fb203c0098a8ed2fa53a6479697b32de1a93d38c27b653e7d357c5f8b8f` |
| `npm run lint` | PASS | `d5abe85db87dd9507847f9075aaf0ba9f2beb49a95a8f211a646f5403235cb66` |
| `npm run typecheck` | PASS | `809ef3abe4a6d21938a073d6e19ae7a489347937b99131a3ee1ed12ce36dadb5` |
| `npm run build` | PASS | `304ceb181edf48a11ddb320991b47283598d9304195a8295c22378c7d68ef45e` |
| `npm run test:python` no macOS | 891 testes; 754 PASS, 137 skips, zero falhas | `66b90d0585d27dd95663f719c8836fd3a260f54f6e2de5f8a32777c38443008a` |
| `npm test` | 2.353 testes; 2.207 PASS, 146 skips, zero falhas | `9b0ae8e2f23ee30f1a6764ba74c284487b0fdd903499d5ff60ff517a7f910a96` |

Logs descartáveis em `/tmp/`: `posta-final-v5-handoff-focused-20261204.log`, `posta-final-v5-handoff-continuity-focused-20261204.log`, `posta-final-v5-handoff-lint-20261204.log`, `posta-final-v5-handoff-typecheck-20261204.log`, `posta-final-v5-handoff-build-20261204.log`, `posta-final-v5-handoff-python-20261204.log` e `posta-final-v5-handoff-npm-20261204.log`. `git diff --check` passou e a worktree estava limpa antes deste relatório.

## Limites

O handoff usa sockets, receipt e `offer → ack → accepted` reais em fixture Linux, mas owner/release/topologia continuam sintéticos; não há caller operacional nem combinação V5 real de Node + quatro helpers. O coletor estrutural permanece diagnóstico, sem policy por fase ou `mode(runtime)` positivo. A continuidade 6b usa um relógio sintético apenas em child de teste e não prova autoridade externa, exclusão de escritores, Workerd em voo ou custódia independente. Story 0.2.1 e Story 1.1.1 seguem `InProgress` local com ACs completos abertos; mães 0.2/1.1 não são promovidas. Ingresso 2xx, ACK, `DeleteMessage`, scheduler produtivo e envio continuam bloqueados.

### File List

- `docs/qa/local-integration-continuity6b-v5-handoff-20261204.md`
- `docs/stories/0.2.1.story.md`
- `docs/stories/1.1.1.story.md`
