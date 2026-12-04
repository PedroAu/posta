# QA independente — pin da âncora na fixture V5

**Base revisada:** @dev `1968eae`, @architect `f07671b`, Story 0.2.1. **Decisão: GO/PASS somente para integrar a fixture local.** Release/runtime V5, cinco processos, AC1–6, grants, ACK e envio permanecem BLOCK; status da filha `InProgress`. `candidateV5:false` e `selectionAllowed:false` foram preservados.

## Reprodução e contraprova

Reexecutei `tests/linux/run-spool-v5-source-graph-fixture.py` em Docker `node:22.23.5-bookworm` com `--init`, `--network none`, limite 64 PIDs e worktree montada somente leitura. Exit 0. O manifesto tinha oito arquivos, sete fontes importadas por FDs 40–46 e filho no FD35. A saída registrou `fixtureManifestSha256=cced68a72673118c7b0c4e719b37620a770489978761b7c774af289dd5754f62`, `pinnedAnchorSource:fixture-code-constant`, `launcherSourceImported:true`, `launcherMainInvoked:false` e seleção fechada. JSON local `/private/tmp/posta-v5-pinned-qa-fixture-20261204.json`, SHA-256 `c3e81d8c23c690201e5b1cc8c6c8d008746161a9914a73e7f8d996b76e744317`.

Os sete testes herdados passaram **7/7**. Acrescentei ao teste QA um negativo independente que muda a fonte do coletor V5 (não o launcher), gera manifesto e digest novos, confirma que `verify_graph` genérico aceita a árvore coerente e que `verify_pinned_graph` a recusa sob o pin anterior. O conjunto Linux passou **8/8**. Logs locais: `/private/tmp/posta-v5-pinned-qa-focused-20261204.log` SHA-256 `874d178754b00622249233841200c9ea949d3315bf886fb5a2eb7ce0f5788e31` e `/private/tmp/posta-v5-pinned-qa-expanded-20261204.log` SHA-256 `e518ab5a4d7e323525a701928fa2ce5de02f1ee6e266070456fd9a042777b21b`.

O pin literal é definido no código da fixture antes do staging; `verify_pinned_graph` não recebe o digest recém-gerado como autoridade. SHA-256 da fixture `e1843df357feddffc7a383fd32502570956ae04a050d83138009fb9d1c79b1e0` e do launcher lido `893569b52e1e4f37be4ac944cc909f56aee112d1aec9c6edff73bfa1bc875f3d` conferem com o handoff. `git diff 1968eae^ 1968eae -- server packages bin scripts infra .aiox-core` foi vazio: nenhuma fonte operacional foi editada neste recorte.

## Limite da prova

O pin está fora do staging, mas dentro do código **de teste**. Um agente que altere código e pin juntos produz outra fixture coerente; nenhuma cadeia de release selecionada confia esse digest. O launcher Posta foi lido/importado pelo filho cooperativo; `main()` não foi chamado e a fixture não executa seu bootstrap ou `acquire_spool_closed_pair`. Leituras sequenciais de `/proc` e pidfd não são snapshot atômico contra ABA adversarial. Não há systemd, cinco processos, handoff A29/A30, inventário de FDs por fase ou probes pós-exec. O próximo gate continua sendo a seleção de manifest/loader confiada pela release e a composição real descrita na Story.

## Gates

| Gate | Resultado | Evidência |
| --- | --- | --- |
| `npm run lint` | exit 0, seis infos existentes | saída da sessão QA |
| `npm run typecheck` | exit 0 | saída da sessão QA |
| `npm run build` | exit 0 | saída da sessão QA |
| `npm test` | 2.356 testes, 2.210 PASS, 146 skips, zero falhas | `/private/tmp/posta-v5-pinned-qa-npm-20261204.log`, SHA-256 `16302faa64bff61e9cefd293079d2aab9425f84db94533cedf8564c01f54e55c` |
| `TMPDIR=/Users/pedroaugusto/t npm run test:python` | 920 testes, 163 skips, zero falhas | `/private/tmp/posta-v5-pinned-qa-python-20261204.log`, SHA-256 `d1d3b3bc4a30ad110e95f0c51e930e67b9aaa35cac5b3d47277a43a15fe18c9f` |
| Docker Linux dirigido | 8/8 PASS | logs acima |

Antes da suíte Python, ajustei somente o grupo local de `tests/` de `wheel` para `staff`, pré-condição dos testes de ledger; não há diff versionado ou relaxamento de verificador. `git diff --check` PASS. Nenhuma chamada AWS/SES, banco real, grant, ACK, `DeleteMessage` ou envio ocorreu.

## File List QA

- `tests/qa_spool_v5_source_graph_review_test.py` — negativo adicional da âncora fixa com outra fonte V5.
- `docs/qa/story-0-2-1-v5-pinned-anchor-qa-review-20261204.md` — decisão, evidência e limites.
- `docs/stories/0.2.1.story.md` — resultado QA, sem alterar lifecycle ou File List de desenvolvimento.
