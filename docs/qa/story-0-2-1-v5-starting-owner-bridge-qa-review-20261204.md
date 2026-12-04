# Story 0.2.1 — revisão QA independente da bridge de owner pré-fork

**Candidato:** `e868527609a49b557fe0f4bd1cf1627c7995b30f`, base `4e64861`, em worktree QA isolada. **Decisão:** GO/PASS somente para integrar a primitiva V5 não selecionada e seus testes. A Story segue `InProgress`; loader/manifest/release V5, cinco processos, runtime, AC1–6 e operação continuam BLOCK.

## Escopo e ordem de confiança

O diff não altera `SupervisorSpoolClosedPair._owner()`. `AuthenticatedStartingOwner` aparece apenas no novo módulo e nos testes; não há import/call site operacional nem entrada em `SOURCES`/manifest V2. A construção exige peer tuple estrita, `launcher.FIXED_UNIT`, identidade da role, UID/GID do account, `_refresh_release()`, seleção pinada e propriedades/startTick do processo. Chama `profile.load_policy()` sem payload antes de `role_identity(..., allow_starting=True, policy=policy)`, exige retorno `None`, então requer singleton de `ClosedSpoolLauncherPopulation` e `ReleaseVerifier.verify_starting_process(pid, processes=(pid,)) is True`. Reconfere propriedades, startTick e seleção antes do selo.

O selo contém tupla de PID, startTick, InvocationID, cgroup, UID/GID, manifest SHA e fragmento; as cópias de propriedades e seleção são tuplas e a atribuição comum é recusada. Cada leitura de `authenticated_starting_owner` refaz `_refresh_release`, seleção, propriedades, IDs, singleton, policy, role e verificador de processo antes de devolver a tupla. Isso é uma primitiva local testada por fake; o source novo ainda não pertence ao capture chain autenticado, portanto o selo não pode ser usado como autoridade operacional.

## Execução QA

| Gate | Resultado |
| --- | --- |
| Docker Linux sem rede: `python3 -B -m unittest tests.spool_closed_starting_owner_test tests.qa_spool_closed_starting_owner_review_test tests.spool_closed_handoff_test tests.spool_closed_peer_test -q` | 38/38 PASS, zero skips. Inclui 14 testes fake do autor, 2 contraprovas QA e regressões de handoff/transporte. |
| Contraprovas QA | Cada leitura do selo refaz `load_policy → role_identity → verify_starting_process`; troca do objeto verifier e mudança de `ControlPID` após construção são recusadas. Mac: 2 skips explícitos. |
| `npm_config_offline=true python3 -B tests/linux/run-supervisor-v2-selected-release-fixture.py` | Exit 0 em fixture descartável sem rede; o `ReleaseVerifier` V2 capturado recusou `/bin/sleep` (`sleepRejectedAsLauncher:true`), com `servicesStarted:false`, `systemdVerified:false` e `productionReady:false`. QA criou só o caminho ignorado vazio `node_modules/esbuild/bin/esbuild` para receber o bind do binário verificado por integridade dentro do contêiner; nenhum arquivo versionado ou binário da release foi modificado. |
| Hashes do source, teste autor e fixture V2; logs do autor | Conferem com o relatório do recorte. O log Node registra 2.356 testes, 2.210 PASS, 146 skips e zero falhas; as suítes integrais não foram repetidas por QA. |
| `git diff --check` | Exit 0 nesta revisão. |

O primeiro `npm run test:python` do autor **falhou** (907 testes, 4 falhas, 48 erros, 150 skips). No Mac, o caminho `node_modules/esbuild/bin/esbuild` continha um wrapper `#!/usr/bin/env node`, enquanto o empacotador usa `PATH=/usr/bin:/bin` e o Node está fora desse PATH. Após substituir temporariamente somente esse arquivo ignorado pelo binário nativo, a segunda execução passou: 908 testes, 151 skips, zero falhas. Conferi os hashes dos dois logs, seus rodapés e o wrapper restaurado na worktree do autor. A passagem condicionada pelo binário local não valida uma release V5 nem um launcher em systemd.

## Limite

O positivo do selo usa fake para policy, role, producer e release; o negativo V2 real prova apenas que `/bin/sleep` é recusado. Faltam loader/manifest V5 que autentiquem esta própria classe, vínculo de identidade ao par, positivo com launcher Python real sob systemd, quatro helpers, inventário FD por fase, receipt/probes e policy revisada. Nenhum `mode(runtime)` positivo, grant, ACK/2xx, `DeleteMessage`, AWS, deploy ou envio foi exercitado. V4 e `_owner()` permanecem sem diff.

### File List desta revisão QA

- `tests/qa_spool_closed_starting_owner_review_test.py`
- `docs/qa/story-0-2-1-v5-starting-owner-bridge-qa-review-20261204.md`
- `docs/stories/0.2.1.story.md` (QA Results e File List)
