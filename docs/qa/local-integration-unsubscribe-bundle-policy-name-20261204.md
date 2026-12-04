# Integração local — identificador do bundle de descadastro

**Data:** 04/12/2026. **Branch:** `codex/posta-final-local-integration-20261203`. **Head dos gates:** `c0b61da`. Os commits locais `15f2fc3` (correção) e `c0b61da` (QA independente) foram integrados sem conflito sobre o [checkpoint anterior](local-integration-v5-structural-collector-20261204.md). Nenhum push, AWS, deploy, banco real ou envio ocorreu nesta etapa.

O bundle real do intake passou a respeitar a política restrita já existente após renomear somente oito usos locais de `binding` para `jobBindingRow` em `server/intake/operational-unsubscribe-readset.mjs`. O teste novo confirma que `process.binding("fs")` continua proibido. [Relatório do desenvolvimento](story-1-2-1-bundle-policy-name-fix-20261204.md) e [parecer QA](story-1-2-1-bundle-policy-name-fix-qa-review-20261204.md) limitam o GO à integração local; nenhuma regra da allowlist, loader ou ordem do readset foi alterada.

| Gate na árvore integrada | Resultado | SHA-256 do log em `/tmp` |
| --- | --- | --- |
| `npm run lint` | PASS | `a0283ca8192786b2ac24e7b73ffcd1837f3d917ea02539c1f393e6aeafd3adca` |
| `npm run typecheck` | PASS | `809ef3abe4a6d21938a073d6e19ae7a489347937b99131a3ee1ed12ce36dadb5` |
| `npm run build` | PASS | `cf9e7eb2e54d835f27db6f6e532f50341ff3553c1e6297966560ee524efc9f4c` |
| `npm run test:python` | 879 testes; 754 PASS, 125 skips, zero falhas | `cac44885c558e2a5ddada4ae7e21bac2efc546b8d095c27ae8be3284253a51bc` |
| `npm test` | 2.351 testes; 2.205 PASS, 146 skips, zero falhas | `29aff5244b783f676964c38aa9963b9f8dd83a146c5667fa6fb1b8351edf5ec8` |

Logs: `/tmp/posta-final-bundle-name-lint-20261204.log`, `/tmp/posta-final-bundle-name-typecheck-20261204.log`, `/tmp/posta-final-bundle-name-build-20261204.log`, `/tmp/posta-final-bundle-name-python-20261204.log` e `/tmp/posta-final-bundle-name-npm-20261204.log`. `git diff --check` passou; a worktree estava limpa antes deste relatório. O teste Python do bundle real e o negativo passaram 2/2; os testes Linux focados de readset/FD7/GET passaram 27/27 no recorte de desenvolvimento e foram reproduzidos pelo QA.

**Limite:** a Story 1.2.1 segue `Done` apenas para o readset local com QA CONCERNS. AC9 da Story 1.2, origem P1 real, ingresso durável, ACK, agendamento produtivo e envio real continuam bloqueados por gates próprios. Esta correção de nome não constitui prova operacional de release.

### File List

- `docs/qa/local-integration-unsubscribe-bundle-policy-name-20261204.md`
- `docs/stories/1.2.1.story.md`
