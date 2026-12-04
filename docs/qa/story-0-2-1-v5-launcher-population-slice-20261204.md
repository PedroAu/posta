# Story 0.2.1 — população singleton pré-fork sob systemd privado

**@dev, 04/12/2026; base integrada `6cd1c29`.** Esta fatia implementa somente o produtor concreto de `launcher_process_population(peerPid)` exigido por `SupervisorSpoolClosedPair._owner()`. `ClosedSpoolLauncherPopulation` consulta `systemctl --system show --all` por caminho absoluto e ambiente fixo, lê `MainPID`, `ControlPID`, `ControlGroup`, `InvocationID` e fragmento da unit, depois lê `/proc/<pid>/stat`, `status`, `cgroup` e o `cgroup.procs` exato. Exige MainPID único, PPID 1, UID/GID pinados nos quatro campos, InvocationID/fragmento pinados e revalida propriedades, identidade e membros antes de retornar `(peerPid,)`. Não expõe `verify_bootstrap_topology`, `verified_spool_peers`, `operation_scope_spool_material` ou bool de release.

## Execução e limites da prova

`sh tests/linux/run-spool-v5-launcher-population-systemd.sh` iniciou um contêiner descartável com systemd PID 1, cgroup privado gravável, rede desligada, worktree somente leitura e imagem pinada `posta-systemd-fixture:20261202` (`sha256:2112f316cbc398294094df1850c75d4b70a0c50f4fb9a4b495f7a2c521b42d29`). A fixture criou somente uma unit **sintética** com `/bin/sleep 60` e depois outra execução da mesma unit com `/bin/sh` e um filho. Resultado: singleton aceito; PID, InvocationID, UID e fragmento divergentes recusados; PATH herdado não alterou o `systemctl` selecionado; filho extra em `cgroup.procs` recusado. Log local `/tmp/posta-v5-launcher-population-systemd-20261204.log`, SHA-256 `da6dd6ae6f9aebd7afb6540a6c03c182920d1f99713a9aefca6dbb9f1475a47c`.

O positivo usa `/bin/sleep`, portanto **não autentica** Python launcher, argv, source FD, bytes da release, `offer`/`accepted` ou quatro helpers. A fixture obtém InvocationID e FragmentPath da própria unit e os entrega ao produtor: isso testa comparação local, **não** um pin independente de seleção. A ligação futura precisa receber esses valores de perfil/release/manifest autenticados e executar `ReleaseVerifier.verify_starting_process()` no mesmo escopo, com rechecagem de owner e propriedades. Duas leituras iguais de `cgroup.procs` recusam o filho presente no checkpoint; não provam ausência contínua entre leituras.

Hashes SHA-256 dos bytes deste recorte:

| Fonte | SHA-256 |
| --- | --- |
| `scripts/posta_spool_closed_launcher_population.py` | `1cc3f1bc66e11dd269485429da8acc25de2cdb30bf1c61ffceb91e76c540f53d` |
| `tests/linux/run-spool-v5-launcher-population-systemd.py` | `129b4bed3b3a62cc24da88322000568b237ee5ec8c5333cd04b7a9c8d93ba8c9` |
| `tests/linux/run-spool-v5-launcher-population-systemd.sh` | `40707b3c014352b285ddd7587cc8913028c7d95bf2e4e4d610cfaea0428bcd11` |

## Gates

- Linux/systemd isolado: PASS para os oito campos do log, incluindo `runtimeSelected:false`.
- `npm run lint`: PASS, seis infos; `npm run typecheck`: PASS; `npm run build`: PASS.
- `npm test`: 2.353 testes, 2.207 PASS, 146 skips, zero falhas; log `/tmp/posta-v5-launcher-population-node-20261204.log`, SHA-256 `d50d9e21e3308eb15a7b8d624c40a20e733eb2643a09c587abbff56656ffa8e3`.
- `npm run test:python`: 891 testes, 137 skips, zero falhas; log `/tmp/posta-v5-launcher-population-python-20261204.log`, SHA-256 `06ded7ccb83c7f8d2f00de5e1055dd005de4760badd690ea870b9c8c789b023b`.
- `git diff --check`: PASS sobre os bytes finais.

## Próxima composição bloqueada

`ReleaseVerifier.verify_starting_process()` V2 aceita até três PIDs e só dois helpers; `RoleProfileV2.role_identity()` exige três no cgroup convergido. O baseline atual declara `candidateV5:false` e `selectionAllowed:false`. Ainda faltam perfil/release V5 próprios com manifest/policy de quatro helpers e hashes efetivos, bridge autenticada `FD→source` para `/proc/self/fd/<n>`, launcher/entrypoint de cinco processos, policy de FDs por fase revisada e os produtores concretos de `verify_bootstrap_topology`, `verified_spool_peers` e `operation_scope_spool_material`. O coletor diagnóstico não gera essa policy. Nenhum `mode(runtime)` positivo, grant, scope spool, ACK/2xx, `DeleteMessage`, AWS, deploy ou envio foi executado; V4 não mudou. **GO somente para re-review desta população pré-fork; BLOCK para cinco processos V5, seleção e AC1–6.**
