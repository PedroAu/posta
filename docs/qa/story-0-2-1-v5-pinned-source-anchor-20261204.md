# Story 0.2.1 — pin de âncora da fixture V5

**Estado:** handoff @dev de um recorte local fechado para revisão @architect/@qa. `candidateV5:false`; `selectionAllowed:false`. Não há release V5, launcher operacional integrado, runtime positivo ou efeito externo.

## Mudança e fronteira

A [fixture anterior](story-0-2-1-v5-source-graph-fixture-20261204.md) calculava o digest do manifesto recém-gerado e o entregava ao verificador. A fixture agora mantém `FIXTURE_TRUSTED_MANIFEST_SHA256=cced68a72673118c7b0c4e719b37620a770489978761b7c774af289dd5754f62` no código, fora do diretório staging, antes de copiá-lo ou gerar o manifesto. `verify_pinned_graph` usa somente esse pin; não aprende o digest do manifesto que acabou de montar. O grafo inclui os bytes de `scripts/posta_intake_coordinator_openat.py` como sétima fonte e o filho de teste carrega sete módulos por FDs 40–46. O pai continua conferindo `/proc`/pidfd, argv, executável, FDs, inode, bytes e startTick do **filho de fixture**.

O teste independente do novo recorte cria uma árvore coerente com fonte do launcher alterada, novo manifesto e novo digest. `verify_graph` genérico aceita essa árvore quando recebe o novo digest como parâmetro; `verify_pinned_graph` a recusa com o pin anterior. Isso demonstra que o pin congela a fonte esperada **neste ensaio**. O pin está no próprio código de teste, não numa seleção root-owned confiada por uma release; quem puder alterar código e pin pode substituí-los juntos. A importação do launcher verifica seus bytes carregados no filho cooperativo, mas não executa `main()` nem o bootstrap Posta.

O launcher real ainda não tem call site de `acquire_spool_closed_pair` e `AuthenticatedStartingOwner` segue sem seleção. Não há fonte de policy/manifest V5 confiada pelo supervisor, prova positiva do launcher sob systemd, cinco processos, inventário integral/FDs por fase, handoff A29/A30 ou probes pós-exec. Não chamar esta âncora de autenticação de release, nem aceitar `mode(runtime)`, AC1–6, grants, ACK, `DeleteMessage` ou envio.

## Reprodução

Worktree isolada baseada em `4571e04`, Docker `node:22.23.5-bookworm` com `--init`, `--network none`, 64 PIDs e código montado somente leitura:

```sh
docker run --rm --init --network none --pids-limit 64 --mount type=bind,src=/private/tmp/posta-v5-trusted-loader-20261204,dst=/workspace,readonly --workdir /workspace node:22.23.5-bookworm python3 -B tests/linux/run-spool-v5-source-graph-fixture.py
docker run --rm --init --network none --pids-limit 64 --mount type=bind,src=/private/tmp/posta-v5-trusted-loader-20261204,dst=/workspace,readonly --workdir /workspace node:22.23.5-bookworm python3 -B -m unittest tests.spool_v5_pinned_source_fixture_test tests.qa_spool_v5_source_graph_review_test -v
```

Fixture PASS: 8 arquivos no manifesto, 7 fontes por FD, filho pinado, flags de não seleção e negativos existentes. A saída marca `launcherSourceImported:true` e `launcherMainInvoked:false`. Testes dirigidos 7/7 PASS, inclusive a substituição coerente recusada pelo pin antigo. Nenhuma fonte operacional, protocolo, unit ou instalador foi alterado. `git diff --check` PASS.

| Fonte | SHA-256 |
| --- | --- |
| `tests/linux/run-spool-v5-source-graph-fixture.py` | `e1843df357feddffc7a383fd32502570956ae04a050d83138009fb9d1c79b1e0` |
| `tests/spool_v5_pinned_source_fixture_test.py` | `80ca57d9c6e9a990b716316190e02ff31b4cc63af6714e113881bc5ba70bb09a` |
| launcher lido `scripts/posta_intake_coordinator_openat.py` | `893569b52e1e4f37be4ac944cc909f56aee112d1aec9c6edff73bfa1bc875f3d` |

## Gates

| Gate | Resultado | SHA-256 do log local |
| --- | --- | --- |
| `npm run lint` | PASS, seis infos existentes | `af447db6298b63b0de7b13bfafb6e51071cd9d7c38ba61da8ec4a6e35c8167b7` |
| `npm run typecheck` | PASS | `809ef3abe4a6d21938a073d6e19ae7a489347937b99131a3ee1ed12ce36dadb5` |
| `npm run build` | PASS | `2b53aa58fd7da80ebffdd4b59c5da8a33557336ef2bd07060ee2361b3508f3a2` |
| `npm test` | 2.356 testes, 2.210 PASS, 146 skips, zero falhas | `fbef81741eb026985e91c6cc446e34e8073dd6eb9fcc5f65cb82ecb36cd49ff9` |
| `TMPDIR=/Users/pedroaugusto/t npm run test:python` | 919 testes, 162 skips, zero falhas | `d7d74775dc61ac12443e140f158927f9ed222d1c68038e250f8945d3d1e4bd45` |

Logs: `/private/tmp/posta-v5-trusted-{lint,typecheck,build,npm,python}-20261204.log`. Os três comandos rápidos foram repetidos após ligar `node_modules` da worktree à instalação local existente; a primeira tentativa retornou `command not found` para Biome/tsc porque a worktree ainda não tinha dependências. Antes da suíte Python, o grupo local de `tests/` foi ajustado de `wheel` para `staff`, como exigido pelos testes do ledger; isso alterou apenas metadado da worktree e não código nem verificadores.

## File List

- `tests/linux/run-spool-v5-source-graph-fixture.py` — inclui o launcher real no grafo e pin fixo do manifesto da fixture.
- `tests/spool_v5_pinned_source_fixture_test.py` — positivo pinado e negativo de manifesto coerente regenerado.
- `docs/qa/story-0-2-1-v5-pinned-source-anchor-20261204.md` — evidência e limites.
- `docs/stories/0.2.1.story.md` — checklist e File List.
