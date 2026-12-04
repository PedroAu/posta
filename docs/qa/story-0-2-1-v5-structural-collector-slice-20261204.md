# Story 0.2.1 — coleta estrutural Linux sem seleção V5

**Data:** 04/12/2026. **Base:** `2387a10`. **Worktree:** `codex/posta-021-first-five-process-fixture-20261204`. Este recorte acrescenta somente um coletor diagnóstico em `tests/linux/` e testes. Nenhum entrypoint, release, policy, FD6 ou runtime produtivo foi alterado.

## Artefato e limite

`capture_process` lê `stat` com `comm` entre parênteses, PID/startTick/PPID, os quatro UID/GID de `status`, cgroup, `exe`, `argv`, fonte explícita do fixture e **todos** os FDs e fdinfo do PID. Para cada descritor registra número, tipo, `fstat` device/inode/mode, flags octais canônicas (original só diagnóstico) e link apenas diagnóstico. Cada linha `tfd` de epoll fornece seu próprio `fd/ino/sdev`; o `sdev` é convertido somente pelo perfil Linux interno 12:20/glibc explícito, com round-trip e vetores 8:1 e 0:256. O eventpoll só aceita linhas base `pos/flags/mnt_id/ino` e linhas `tfd` completas; linhas de watch com espaço inicial, campos trocados, duplicata, token sdev inválido e linha desconhecida falham. A emissão de múltiplos watches pelo kernel pode vir fora da ordem numérica; o coletor preserva suas identidades e ordena a representação final por FD, como espera o comparador puro. ABI desconhecida, fonte sem vínculo com argv, `/proc` parcial ou identidade/FDs alterados entre as leituras geram `IncompleteInventory`.

`capture_phase` recebe cinco papéis explícitos e um supervisor separado, captura ambos, lê todos os membros do cgroup unificado, exige que os cinco PIDs estejam entre eles e repete identidade e FDs depois do snapshot agregado. O resultado é imutável e observacional; não retorna `True`, policy, elegibilidade, scope ou grant. O teste Linux instancia seis processos Python sintéticos em um cgroup de contêiner, com dois pipes e epoll reais, e executa as fases nomeadas `node-structural` e `post-probes` somente como rótulos diagnósticos. Em ambas as fases foram observados **8 FDs em cada um dos cinco papéis e no supervisor**; o cgroup continha **8 PIDs**, incluindo os processos do harness. Essa população **não** é Node + quatro helpers da release V5, nem cgroup exclusivo da unit; a fotografia não foi promovida a veredito. Não houve `SupervisorSpoolClosedPair`/handoff/probe real nesta fatia.

## Bloqueios concretos para o primeiro gate completo

- `SupervisorSpoolClosedPair._owner()` chama `spool_closed_verifier.launcher_process_population`; `take_supervisor_channels()` exige `verify_bootstrap_topology`. Não há produtor selecionado dessas interfaces. Ligar um callback `True` ao coletor contornaria a procedência exigida pelo contrato.
- O baseline empacota o entrypoint atual e declara `candidateV5:false`/`selectionAllowed:false`. O launcher/release atuais ainda não instalam a combinação de cinco processos, FD29/30/31 e source/argv de quatro helpers no mesmo manifest/policy. Os pares/monitor locais existentes são não selecionados.
- O coletor exige fonte explícita presente em argv. Um helper lançado por `/proc/self/fd/<n>` requer vínculo externo autenticado entre FD, fonte e hash antes de ser capturado como papel selecionado. `InvocationID` também depende de pin da unit/selection fora de `/proc`; nenhum dos dois é inferido da fotografia.
- A tabela de papéis, cardinalidades e classes dos FDs internos Node/SQLite por fase ainda não foi revisada. `compare_exact_inventory` é puro e não deve aprender essa policy da primeira execução. A observação de `anon_inode` ou cgroup de seis processos sintéticos não elimina a lacuna de OFD/ABA, source, unit ou processo externo.

Portanto este incremento não responde `mode(runtime)`, não fecha AC1–6, não seleciona release V5 e não demonstra handoff A→monitor, dois probes reais, população exata da unit, startup/recovery/teardown ou ausência temporal de FD extra. A Story 0.2 mãe conserva `Draft/NO-GO`; sem grant, ACK/2xx, `DeleteMessage`, AWS, deploy ou envio.

## Execução e rastreio

Comandos focados, em worktree isolada:

```sh
docker run --rm --init --network none --pids-limit 128 --mount type=bind,src=/private/tmp/posta-021-first-five-process-fixture-20261204,dst=/workspace,readonly --workdir /workspace node:22.23.5-bookworm python3 -B -m unittest tests.spool_v5_structural_collector_test -v
docker run --rm --init --network none --pids-limit 128 --mount type=bind,src=/private/tmp/posta-021-first-five-process-fixture-20261204,dst=/workspace,readonly --workdir /workspace node:22.23.5-bookworm python3 -B -m unittest tests.spool_v5_structural_collector_test tests.posta_supervisor_spool_closed_v5_test tests.spool_closed_peer_test tests.spool_closed_inventory_test -q
npm run lint
npm run typecheck
npm run build
npm run test:python
npm test
```

O teste único de base usou `python3 -B -m unittest tests.package_intake_coordinator_release_test.IntakeReleaseTest.test_actual_coordinator_entry_bundles_under_unchanged_restricted_policy -v` na worktree destacada em `2387a10`.

- Teste focado Linux em `node:22.23.5-bookworm`: **5/5 PASS**, incluindo ausência de um PID do cgroup e corrupção de flags/watch.
- Regressões Python combinadas de collector, V5 wire, peer e inventário: **38 testes, 37 PASS, um skip, zero falhas**.
- `npm run lint`, `npm run typecheck`, `npm run build`: exit 0, executados separadamente no host.
- `npm run test:python` no host, tentativa inicial: 872 testes, 22 erros, 119 skips. Desses, 21 vinham do GID local `tests/` = `wheel` contra GID efetivo `staff`; corrigi somente o metadado local, sem diff versionado. Na repetição: 872 testes, **um erro**, 119 skips. O erro remanescente é `test_actual_coordinator_entry_bundles_under_unchanged_restricted_policy`, em `_strict_source_policy`/`FORBIDDEN_IDENTIFIERS` do empacotador. O teste único reproduziu o **mesmo erro no commit base exato `2387a10`** em worktree temporária removida após a checagem. A causa do identificador proibido não foi diagnosticada neste recorte. Portanto o gate Python geral **não passou**.
- Docker Python integral, primeiro com a imagem `posta-systemd-fixture`: 842 testes, 60 falhas, 99 erros, 34 skips, com Node 22/dependências ausentes. Repetido em `node:22.23.5-bookworm` e dependências montadas: 872 testes, 7 falhas, 111 erros, 35 skips; vários testes de instalação exigem layout gravável que o mount somente leitura não fornece. Nenhuma das duas execuções é evidência de regressão do coletor ou gate geral aprovado. O log da segunda substituiu o da primeira; as contagens da primeira foram observadas no terminal, sem hash preservado.
- `npm test`: 2.351 testes, **2.205 PASS**, zero falhas, 146 skips. A suíte Node não executa os testes Python novos; o foco Linux final passou após a última mudança do parser.
- `git diff --check`: exit 0 após relatório final.
- Dados temporários, seis processos Python, sem banco real ou rede. O contêiner usa `--init`, `--network none`, worktree somente leitura e limite de 64 PIDs.

Logs locais e SHA-256 (não versionados):

| Execução | Log em `/tmp` | SHA-256 |
| --- | --- | --- |
| Linux focado | `posta-021-v5-structural-focused-20261204.log` | `aa1f99ac6cd2bc345e7d8a4654bbc290eaad06aa0bbf9e9d65c7eb4ca6440528` |
| Linux regressões | `posta-021-v5-structural-regression-20261204.log` | `453a7343ee404d9cf82f0541fa0fc10f96ee78cbb3becf4826cce159041e772e` |
| lint | `posta-021-v5-structural-lint-20261204.log` | `1b61e6dd98cc5a5a299a180c3df40632ffc223ca14ce111c485bda03baffcbe1` |
| typecheck | `posta-021-v5-structural-typecheck-20261204.log` | `809ef3abe4a6d21938a073d6e19ae7a489347937b99131a3ee1ed12ce36dadb5` |
| build | `posta-021-v5-structural-build-20261204.log` | `149c9d440e6b25fb884d9028acd1d9579d0e056cc957a04dead1b6960d1640ec` |
| Python host final | `posta-021-v5-structural-python-host-20261204.log` | `1f57def7a58283319e6cde1c24ec3e89a24c3bf36017e2b115ea12fc5306f015` |
| Python Docker segundo | `posta-021-v5-structural-python-20261204.log` | `277d25d92dc72076e2ff035446249b09e41fbaf6687d8e3f736c1b33804aa375` |
| packager no base | `posta-021-v5-structural-base-packager-20261204.log` | `bea04381f34f3ff40830993ed424195de38c893487830eebd1457bb924d22396` |
| Node integral | `posta-021-v5-structural-npm-20261204.log` | `2d2326fea5bd67b350431fffaa23ea8b7bf8497bd438c6dbcfcd04dd66dc1cf5` |

Arquivos executáveis SHA-256: `tests/linux/spool_v5_structural_collector.py` = `eb723bdb4adf8841a05cdfe62899c62d769cf69865908bca80c3900667918f6c`; `tests/spool_v5_structural_collector_test.py` = `4f20855956fc6a4b63cd692b3ac2f85300529ac48dd26e177e65a82bd810d8c0`.

### File List deste recorte

- `tests/linux/spool_v5_structural_collector.py`
- `tests/spool_v5_structural_collector_test.py`
- `docs/qa/story-0-2-1-v5-structural-collector-slice-20261204.md`
- `docs/stories/0.2.1.story.md`
