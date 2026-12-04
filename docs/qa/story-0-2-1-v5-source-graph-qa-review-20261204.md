# QA independente — grafo de fontes V5 em fixture Linux

**Base revisada:** implementação `9c76662` e parecer arquitetural `304b44c`, Story 0.2.1. **Decisão: GO/PASS somente para integrar a fixture local.** A Story permanece `InProgress`; BLOCK para primeiro gate completo de cinco processos, seleção/release V5, `mode(runtime)` positivo, AC1–6, grants, ACK e envio. `candidateV5:false` e `selectionAllowed:false` são parte do resultado, não pendências removidas.

## Provas reproduzidas

Em worktree QA isolada, reexecutei `tests/linux/run-spool-v5-source-graph-fixture.py` no Docker `node:22.23.5-bookworm` com `--init`, `--network none`, 64 PIDs e fonte montada somente leitura. Exit 0; saída com sete arquivos, seis fontes carregadas por FDs 40–45, filho em FD35, e recusas de âncora, processo, mutação, entrada extra e symlink. SHA-256 da fonte do ensaio `c2fcf1118e6c65d65307a93ea6d0fbfdcbd94ac4998aba6750689d62235bf39e`, igual ao handoff. Saída local `/private/tmp/posta-v5-source-qa-fixture-20261204.json`, SHA-256 `39386aa4a3f5480d7d8d51a6ecb7053a20ed2ca093b908498c0ba5096ca7086c`.

Acrescentei `tests/qa_spool_v5_source_graph_review_test.py` e executei seus **6/6 casos** no mesmo Docker fechado. A contraprova recusa âncora errada e flags de seleção, mode/owner/nlink divergentes, entrada extra, symlink, modo do diretório, processo `/bin/sleep` e reutilização de pins de identidade após apagar e recriar bytes idênticos. Um caso positivo troca uma fonte, gera novo manifest e nova âncora e demonstra que `verify_graph` aceita a árvore substituta coerente. Isso delimita a fronteira: a âncora criada pela fixture **não** é uma âncora de release confiada externamente. Log `/private/tmp/posta-v5-source-qa-focused-20261204.log`, SHA-256 `ecfb3c9996b0075098e19f9826c3adaeac50170269312099055a6cd29eb616b9`. No macOS, os seis testes são corretamente ignorados; a execução válida é Linux/root no container.

`git diff 9c76662^ 9c76662 -- server packages bin scripts infra .aiox-core` é vazio: este recorte não modifica código operacional. O verificador abre arquivos com `O_NOFOLLOW` e exige owner/mode/nlink, digest e identidade estável nas leituras da fixture. O filho importa fontes por FDs e o pai observa argv, executável, inode, hash, startTick e pidfd. Esses pontos são observações de um filho cooperativo em instantes distintos; não compõem snapshot atômico de `/proc` nem excluem ABA adversarial. Tampouco provam launcher Posta, bootstrap original, systemd, handoff, cinco processos ou policy de FDs de uma release selecionada.

## Gates e alcance

| Gate | Resultado | Evidência |
| --- | --- | --- |
| `npm run lint` | exit 0, seis infos preexistentes | saída da sessão QA |
| `npm run typecheck` | exit 0 | saída da sessão QA |
| `npm run build` | exit 0 | saída da sessão QA |
| `npm test` | 2.356 testes, 2.210 PASS, 146 skips, zero falhas | `/private/tmp/posta-v5-source-qa-npm-20261204.log`, SHA-256 `2233b8ff611ba08fed1de81411b07bd2b8f020992e1769238c0de2d778102dbd` |
| `TMPDIR=/Users/pedroaugusto/t npm run test:python` | 916 testes, 159 skips, zero falhas | `/private/tmp/posta-v5-source-qa-python-20261204.log`, SHA-256 `3a87af130e3666c9ba6b301d95c85f03a02ccda5706ee5a2e49ee103d776de8a` |
| Docker Linux QA focado | 6/6 PASS | log acima |

Antes da suíte Python, ajustei somente o grupo local de `tests/` de `wheel` para `staff`, pois os testes de ledger exigem igualdade com o GID efetivo; não houve diff versionado nem relaxamento do verificador. `git diff --check` PASS.

**Conclusão:** integrar a fixture e estes testes como evidência estrutural parcial. O próximo gate precisa de manifesto/loader V5 pinado por autoridade externa, launcher Python Posta sob systemd, cinco processos, bootstrap e handoff originais, inventário exato por fase e provas pós-exec revisadas. Esta revisão não autoriza AWS/SES, banco real, grant, ACK, `DeleteMessage` ou envio.

## File List QA

- `tests/qa_spool_v5_source_graph_review_test.py` — seis contraprovas independentes Linux.
- `docs/qa/story-0-2-1-v5-source-graph-qa-review-20261204.md` — parecer, evidências e limites.
- `docs/stories/0.2.1.story.md` — resultado QA, sem mudar lifecycle ou File List de desenvolvimento.
