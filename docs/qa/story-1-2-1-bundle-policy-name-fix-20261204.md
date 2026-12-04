# Story 1.2.1 — correção local de identificador no bundle

**Data:** 04/12/2026. **Base:** `ac03aba`. **Worktree:** `codex/posta-unsubscribe-binding-bundle-fix-20261204`.

## Diagnóstico e alteração

O teste Python `test_actual_coordinator_entry_bundles_under_unchanged_restricted_policy` falhava no bundle real: `_strict_source_policy` encontrou identificadores JavaScript `binding` derivados de `server/intake/operational-unsubscribe-readset.mjs:127`. `binding` pertence a `FORBIDDEN_IDENTIFIERS` por design; a regra não diferencia um nome local inofensivo de `process.binding`.

A única alteração de produção renomeia `const binding = bindingEntry.row` e suas oito ocorrências locais para `jobBindingRow`, que indica a origem `read('bindings')`. A expressão, os predicados e a ordem de leitura não mudaram. `FORBIDDEN_IDENTIFIERS`, loader, grafo do bundle e comportamento do readset permanecem iguais. Um teste Python novo exige que `process.binding("fs")` continue recusado pela mesma policy.

## Provas e limites

- `python3 -B -m unittest tests.package_intake_coordinator_release_test.IntakeReleaseTest.test_actual_coordinator_entry_bundles_under_unchanged_restricted_policy tests.package_intake_coordinator_release_test.IntakeReleaseTest.test_process_binding_remains_forbidden_by_source_policy -v`: **2/2 PASS** no nome final `jobBindingRow`.
- `node --test --test-concurrency=2` em Docker Linux `node:22.23.5-bookworm` para `operational-unsubscribe-readset`, `operational-unsubscribe-effective-selection`, `operational-unsubscribe-page129-fd7`, `operational-unsubscribe-context-candidate` e `operational-public-unsubscribe-read`: **27/27 PASS**, zero skips.
- `npm run lint`, `npm run typecheck`, `npm run build`: exit 0, separadamente, no nome final.
- `npm run test:python`: **879 testes, 754 PASS, 125 skips, zero falhas**, no nome final. Antes da execução, somente o grupo local de `tests/` foi ajustado de `wheel` para o GID efetivo `staff`, como exigem fixtures preexistentes; isso não cria diff versionado. A tentativa anterior com `stagedJobRow` também passou, mas não é usada como gate final.
- `npm test`: **não executado nesta worktree**; o integrador fará o gate Node integral sobre o commit incorporado. Os 27 testes Linux dirigidos acima executam o readset corrigido.
- `git diff --check`: exit 0 após o relatório final.

Logs locais (fora do commit) e SHA-256:

| Gate | Log em `/tmp` | SHA-256 |
| --- | --- | --- |
| Bundle e policy | `posta-unsubscribe-binding-python-focused-20261204.log` | `aafae28b00354844949a577f1bcb5044a4b28819986edb86a7b1ab4d1ba4f244` |
| Readset Linux | `posta-unsubscribe-binding-readset-linux-20261204.log` | `b3ad127e566db3af831086319dd0e67f825f9d0f7b6d994d83ab5f871175612a` |
| Python geral | `posta-unsubscribe-binding-python-general-20261204.log` | `6a281785203131d0490222e134b2086031c540397e21087926879e245a66cea2` |
| lint | `posta-unsubscribe-binding-lint-20261204.log` | `c489edae780e5970b489c1ed1788192cc172a92898cfc75fb600fbcfee284647` |
| typecheck | `posta-unsubscribe-binding-typecheck-20261204.log` | `809ef3abe4a6d21938a073d6e19ae7a489347937b99131a3ee1ed12ce36dadb5` |
| build | `posta-unsubscribe-binding-build-20261204.log` | `2fe460009f25fe11bd3acf45c268cffacdc74a891f50a2d05feccd5785550853` |

SHA-256 dos arquivos executáveis finais: `server/intake/operational-unsubscribe-readset.mjs` = `44c57f6b94dc2564b2bdb99dde64946521fb4f8ff126244d5d506266b6ccd8b1`; `tests/package_intake_coordinator_release_test.py` = `1af0c7efd5ea24d254021ed94a6c79160265fb292aee9851735797c172430f8a`.

A Story 1.2.1 permanece `Done` **somente local**. Esta correção não aceita AC9 da mãe 1.2, origem P1 real, ingresso durável, ACK, agendamento, envio ou produção. Sem AWS, push, deploy ou banco real.

### File List deste ajuste

- `server/intake/operational-unsubscribe-readset.mjs`
- `tests/package_intake_coordinator_release_test.py`
- `docs/qa/story-1-2-1-bundle-policy-name-fix-20261204.md`
- `docs/stories/1.2.1.story.md`
