# Story 0.2.1 — revisão QA independente da população pré-fork

**Candidato:** `3dfd22006957a87db6d510eebfc67179266152c9`, base `6cd1c29`, em worktree QA isolada. **Decisão:** GO/PASS somente para integrar o produtor pré-fork não selecionado e sua fixture systemd privada. Cinco processos, release/runtime V5, AC1–6 e operação continuam BLOCK.

## O que foi observado

`ClosedSpoolLauncherPopulation` consulta exclusivamente `/usr/bin/systemctl --system show --all` para a unit fixa `posta-intake-coordinator.service`, com `PATH=/usr/bin:/bin`, `LC_ALL=C`, sem shell e com oito propriedades obrigatórias exatas. A validação exige `MainPID` igual ao peer, `ControlPID=0`, cgroup fixo, `InvocationID` e `FragmentPath` iguais aos valores fornecidos, `ActiveState` ativa/ativando, `Restart=no` e `LoadState=loaded`. O processo precisa ter `PPID=1`, `startTick` positivo, quatro UID e GID pinados e linha cgroup exata; `cgroup.procs` deve conter só o MainPID. O método repete propriedades, processo e membros e exige igualdade antes de devolver o singleton.

A fixture real em systemd privado iniciou uma unit sintética `/bin/sleep 60`, aceitou o singleton e recusou PID, InvocationID, UID e fragmento divergentes. Reiniciou a mesma unit com `/bin/sh` e um filho e recusou o cgroup não singleton. PATH herdado adulterado não desviou o `systemctl`. Os pins InvocationID/FragmentPath positivos foram lidos dessa mesma unit antes de criar o produtor: isso prova comparação local, sem fonte independente de autoridade ou autenticação da release. `/bin/sleep` não é o launcher Python Posta.

## Execução QA

| Gate | Resultado |
| --- | --- |
| `sh tests/linux/run-spool-v5-launcher-population-systemd.sh` | Exit 0; sete flags verdadeiras para singleton e recusas, com `runtimeSelected:false`. Contêiner systemd privado descartável, rede desligada, código somente leitura, imagem pinada. |
| `python3 -B -m unittest tests.qa_spool_v5_launcher_population_review_test -v` em Docker Linux Node 22 | 3/3 PASS. Inclui quatro mudanças entre as duas leituras (InvocationID, startTick, cgroup do processo, membro extra), recusa de propriedade ausente/duplicada/extra e stderr, além de argv/env fixos do `systemctl`. |
| Mesmo teste QA no macOS | 3 skips, zero erros; guarda Linux explícita. |
| `npm run lint`, `npm run typecheck`, `npm run build` | Exit 0 na worktree QA; lint apresentou seis infos preexistentes, sem erro. |
| Hashes de três arquivos do recorte e logs do autor | Conferem com o relatório do autor. Log Node: 2.353 testes, 2.207 PASS, 146 skips, zero falhas. Log Python: 891 testes, 137 skips, zero falhas. Essas suítes integrais não foram repetidas por QA. |
| `git diff --check` | Exit 0 nesta revisão. |

## Limite da decisão

A rechecagem detecta as mudanças observadas entre leituras; não demonstra ausência contínua de processo transitório entre elas. O produtor ainda não recebe pins independentes de perfil/release autenticados nem autentica argv, source FD ou bytes do launcher. Não há composição selecionada de quatro helpers e cinco processos, verificador de peers/receipt, inventário de FDs por fase ou policy V5 revisada. O verificador V2 existente ainda tem limite de três PIDs. Este recorte não dá `mode(runtime)` positivo, grant, ACK/2xx, `DeleteMessage`, deploy ou envio; V4 não mudou.

### File List desta revisão QA

- `tests/qa_spool_v5_launcher_population_review_test.py`
- `docs/qa/story-0-2-1-v5-launcher-population-qa-review-20261204.md`
- `docs/stories/0.2.1.story.md` (QA Results e File List)
