# Story 0.2.1 — bridge candidato do owner pré-fork

**@dev, 04/12/2026; base `4e64861`.** `AuthenticatedStartingOwner` é uma primitiva V5 ainda **não selecionada**. Recebe o peer kernel e um profile V2 já selecionado pelo futuro loader, usa `launcher.FIXED_UNIT` e a identidade/hash da unit da seleção para fixar o fragmento, chama `profile.load_policy()` sem payload e exige `role_identity(..., allow_starting=True, policy=policy) is None`. Depois exige o singleton do `ClosedSpoolLauncherPopulation`, `ReleaseVerifier.verify_starting_process(pid, processes=(pid,))`, propriedades e startTick iguais antes/depois. Sela a tupla `(pid,startTick,InvocationID,ControlGroup,uid,gid,manifestSha256,fragmentPath)`; a propriedade que a expõe repete a verificação. As cópias de propriedades e seleção são tuplas e a classe recusa reatribuição de atributos.

`InvocationID` é dinâmico da unit efetiva, validada por `role_identity`; não vem de env nem de manifest estático. O selo compara a mesma InvocationID nas consultas subsequentes. A policy V2 vem do capture chain existente, não de JSON de fixture. `ReleaseVerifier._refresh_release` valida os bytes/identidade da unit e da seleção antes das leituras. O método V2 `role_identity` não mudou de retorno. A primitiva não implementa `verify_bootstrap_topology`, `verified_spool_peers` ou `operation_scope_spool_material`.

## Evidência executada

1. `python3 -B tests/linux/run-supervisor-v2-selected-release-fixture.py` passou no contêiner sem rede. A release/seleção V2 foi construída, instalada e capturada pela fixture existente; o `ReleaseVerifier.verify_starting_process` **real** recusou `/bin/sleep` como launcher (`sleepRejectedAsLauncher:true`). O resultado declara `servicesStarted:false`, `systemdVerified:false` e `productionReady:false`. Log JSON local `/tmp/posta-v5-starting-owner-selected-release-negative-20261204.json`, SHA-256 `238a2a07954e9272a122bac3431bb78445e4833e8538cc9b4e8703734a077d39`. A primeira tentativa falhou na montagem Docker de `node_modules/esbuild` porque a worktree recém-criada não tinha `node_modules`; `npm ci --ignore-scripts --prefer-offline` criou somente dependências ignoradas, e a repetição passou. Não se atribui essa falha ao código.
2. Docker Linux root, `python3 -B -m unittest tests.spool_closed_starting_owner_test -q`: **14/14 PASS**. O fake explícito testa a ordem `load_policy→role_identity→verify_starting_process`, rechecagem ao ler o selo, guards de peer/UID/fragmento, imutabilidade e recusa de policy ausente, `role_identity` não-`None`, drift em InvocationID, seleção, identidade mutável da seleção, startTick, UID, filho extra e source. O fake verifica apenas a máquina de chamadas; **não** autentica policy/release nem prova um launcher real. Regressão combinada com transporte/handoff: 36/36 PASS.
3. `sh tests/linux/run-spool-v5-launcher-population-systemd.sh`: PASS no systemd privado com `/bin/sleep` sintético, sem selecionar runtime. Log local `/tmp/posta-v5-starting-owner-singleton-20261204.log`, SHA-256 `da6dd6ae6f9aebd7afb6540a6c03c182920d1f99713a9aefca6dbb9f1475a47c`. Este teste cobre somente o produtor singleton anterior; não instancia o bridge autenticado.

Hashes SHA-256 dos arquivos alterados:

| Arquivo | SHA-256 |
| --- | --- |
| `scripts/posta_spool_closed_launcher_population.py` | `3df2da8a086c6c3c9d4e6667c1e4dd5bd96ccca9953adcaa05267d0c0f8af7f6` |
| `tests/spool_closed_starting_owner_test.py` | `75e757a983ad2aee695e589bdb9e42fa85fe6f94b5b9276ad8f8fe77d89d4759` |
| `tests/linux/run-supervisor-v2-selected-release-fixture.py` | `96446d9448fe617bf43e6e01a073a0b3397046592d94aa4606d2e302a320b00b` |

## Gate de integração ainda bloqueado

Um WIP conectou `_owner()` à propriedade `authenticated_starting_owner` por duck typing. @architect mostrou que um objeto substituto poderia devolver singleton e tupla copiada sem executar `role_identity`/effective commands. A ligação foi **removida antes do commit**; `SupervisorSpoolClosedPair._owner()` permanece nos bytes integrados. O adaptador novo também não está em `SOURCES`/manifest V2, portanto seu bytecode/classe não é autenticado pela seleção. Uma ligação segura requer loader/manifest V5 que pine esse source, construa a capability a partir do peer autenticado e vincule sua identidade ao par antes de aceitar o selo. Não há teste positivo do bridge com Python launcher real sob systemd; `/bin/sleep` é só negativo do verificador V2. Nenhum `mode(runtime)` positivo, grant, ACK/2xx, `DeleteMessage`, AWS, deploy ou envio foi executado. Story 0.2.1 permanece `InProgress`; AC1–6 e a composição de cinco processos seguem BLOCK.

## Gates

- `npm run lint`: PASS, log SHA-256 `f8fce5bb6e6ba7305d739c46a421d7e7a059374eeab916115492c78a77ab092f`.
- `npm run typecheck`: PASS, log SHA-256 `809ef3abe4a6d21938a073d6e19ae7a489347937b99131a3ee1ed12ce36dadb5`.
- `npm run build`: PASS, log SHA-256 `a05e312c224a60bf6e1575837ef0c77b9815ed0e3e2ad2ebc3d974c55a019082`.
- `npm test`: PASS, 2.210 testes, 146 skips, zero falhas; log SHA-256 `e5ec35ca696753380e1ecc90b01db4594109c55f1efce2c0b14a8901997fe4aa`.
- `npm run test:python`: primeira tentativa **FAILED** (907 testes, 4 falhas, 48 erros, 150 skips), log SHA-256 `97b989ab01d749ab754d1d5ec57a67963cbc6e3ee4053727dda7ed09e92701b2`. O empacotador executa `node_modules/esbuild/bin/esbuild` com `PATH=/usr/bin:/bin`; o pacote npm no macOS instalou ali um wrapper `#!/usr/bin/env node`, enquanto `node` está em NVM fora do PATH fixo. O teste específico do bundle real reproduziu a falha e passou após trocar temporariamente **apenas o arquivo ignorado em `node_modules`** pelo binário nativo de `@esbuild/darwin-arm64`. Suíte geral repetida nessa condição: **PASS**, 908 testes, 151 skips, zero falhas; log SHA-256 `46237a64196b360c451782b9e3ef1576c78749bd578be3f2ebe68371e5b8252f`. O wrapper original foi restaurado após os testes.
- `git diff --check`: PASS sobre o índice final.
