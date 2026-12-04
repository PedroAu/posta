# Story 0.2.1 — re-review QA da linha `ino:` do eventpoll

Data: 04/12/2026. Revisão independente do commit de correção `0ce947e1c3dd8a4b9786220868ae9491965c6e14` em worktree isolada. A [revisão anterior](story-0-2-1-v5-structural-collector-qa-review-20261204.md) e seu BLOCK sobre `ed5b1a2` permanecem históricos. A contraprova QA versionada daquele commit foi aplicada sem alterações de bytes nesta base (`18c3268`, SHA-256 `2948841b44f21e2eb79dbb424d1846bb3ed90963246c3fb42d61cdff9c5883eb`).

## Decisões separadas

| Gate | Parecer QA | Limite |
| --- | --- | --- |
| Integrar localmente o coletor diagnóstico corrigido, testes do autor e contraprova QA | **GO/PASS** | O parser agora exige exatamente `pos/flags/mnt_id/ino` na base do `fdinfo` eventpoll do perfil Linux observado. Remover `ino:` de um epoll real falha fechado na suíte do autor **e** na contraprova independente antes falha. |
| Selecionar V5/`mode(runtime)`, aceitar AC1–6 ou usar a fotografia como verificador/policy | **BLOCK** | O ensaio ainda usa seis processos Python sintéticos em cgroup compartilhado; faltam bundle/argv e hashes executados, recibo original ligado ao coletor, closeB/handoff/probes, cinco processos da unit, policy por fase, pin de ABI do ambiente e prova de OFD/ABA. |
| Grants spool, ACK/2xx, `DeleteMessage`, remoção de barreira ou envio | **BLOCK** | Nenhuma interface de autoridade externa, fence completo ou release operacional foi composta. Story 0.2 mãe permanece `Draft/NO-GO`. |

## Contraprova resolvida

No commit anterior, retirar apenas a linha base `ino:` de um `fdinfo` epoll real retornava snapshot; a contraprova QA falhava com `IncompleteInventory not raised`. Em `0ce947e`, `_descriptors` compara o conjunto de campos base ao conjunto exato `{pos, flags, mnt_id, ino}`. O novo teste do autor exige a recusa com a linha retirada; o teste QA original não foi abrandado.

Em Docker Linux `node:22.23.5-bookworm`, `--init`, sem rede e com worktree somente leitura:

- `python3 -B -m unittest tests.qa_spool_v5_structural_collector_review_test -v`: **3/3 PASS**, zero skips. Abrange a linha `ino:` ausente, alteração de membro do cgroup e mudança de inode de FD entre passagens. Log `/tmp/posta-021-qa-structural-recheck-20261204.log`, SHA-256 `466454ed87feec6d4f9a50b4f87cf66d9b0ff62b7dfd427673147533bf858930`.
- `python3 -B -m unittest tests.spool_v5_structural_collector_test -v`: **6/6 PASS**, zero skips. Inclui o negativo novo de `ino:` e os anteriores de watch/flags/ABI/cgroup/`/proc` parcial. Log `/tmp/posta-021-author-structural-recheck-20261204.log`, SHA-256 `f27ac500177798ae22e3af3c4637ae55e8cc980a82a60d9451eb6828db7523e5`.

Conferi SHA-256 dos logs focado/regressão/lint/typecheck/build do autor para o patch; coincidem com o [relatório atualizado](story-0-2-1-v5-structural-collector-slice-20261204.md). O relatório registra 39 testes Python combinados (38 PASS/um skip), lint/typecheck/build exit 0. O `npm test` de 2.351 testes/2.205 PASS/146 skips/zero falhas pertence ao commit anterior `ed5b1a2` e não executa os testes Python novos; não o conto como gate integral da correção. O Python geral continua com um erro de empacotamento reproduzido também no base `2387a10`, então não o marco PASS nem o atribuo ao parser. `git diff --check ed5b1a2..0ce947e` passou.

O formato exato de base é válido **para o perfil Linux observado**, sem alegação de universalidade entre kernels. Uma variante sem `ino:` agora é indisponível e exigiria perfil/revisão próprios. A comparação de duas passagens detecta divergências observadas, mas não prova continuidade temporal/OFD nem ausência host-wide de aliases. O coletor continua em `tests/linux/`, sem call site produtivo.

**File List desta QA:** este parecer, o [teste QA congelado](../../tests/qa_spool_v5_structural_collector_review_test.py) e `docs/stories/0.2.1.story.md` (`QA Results` apenas). Status `InProgress` mantido; nenhum código do dev foi modificado por QA. Sem AWS, push, grant, ACK ou envio.

## Ajuste posterior de portabilidade do teste QA

Após o gate integrado apontar três erros novos no macOS, acrescentei **somente** `@unittest.skipUnless(sys.platform == 'linux', 'Linux /proc required')` à classe de contraprovas QA. O teste chama `/proc` apenas no Linux; nenhum oráculo, fixture ou código do coletor foi alterado. O SHA-256 anterior do teste identifica o checkpoint da revisão inicial, e o teste com a guarda passa a ter SHA-256 `7b2a0ddca288b3ba314df9b1620761f3df9795d60b0548cc2a7cd830048e4c7a`.

- macOS: `python3 -B -m unittest tests.qa_spool_v5_structural_collector_review_test -v` → **3 testes, 3 skips, zero erros**. Log `/tmp/posta-021-qa-structural-portability-macos-20261204.log`, SHA-256 `b14bd3b57694c013b1a9cd1a8f159054a1ed144d7bbcac3d769c3a56e1fde4a4`.
- Docker Linux sem rede, worktree somente leitura: mesmo comando → **3/3 PASS, zero skips**. Log `/tmp/posta-021-qa-structural-portability-linux-20261204.log`, SHA-256 `6b6361b31c670c17e835935e240a52e8c1e05ce5bfd17cde49d47f67c61c09e5`.

Esses resultados retiram os três erros de portabilidade introduzidos pelo teste QA. O erro de empacotamento preexistente no gate Python geral permanece separado; esta verificação dirigida não declara `npm run test:python` integral PASS. A decisão GO para integrar somente o coletor diagnóstico corrigido permanece, com V5/AC1–6 bloqueados.
