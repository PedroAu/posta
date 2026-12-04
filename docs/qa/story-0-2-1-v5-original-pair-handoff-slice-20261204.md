# Story 0.2.1 — contenção do handoff do par original

**Escopo @dev, 04/12/2026, base `1077f62`.** Este recorte não seleciona V5 e não conclui o gate de cinco processos. Ele fecha uma lacuna concreta do contrato de composição: entre `take_supervisor_channels()` e a construção do monitor, o par deixa de possuir A29/A30. `SpoolClosedPeerMonitor.from_original_pair()` executa ambas as operações em um único escopo de falha; qualquer exceção fecha os A transferidos e `pair.close()` invalida o receipt/geração. Após handoff, `pair.close()` revoga o monitor registrado no receipt original e tenta fechar os próprios A como último recurso, inclusive em segundo take. A revogação durante probe, poll ou idle fecha também o par original. O construtor direto continua exigindo o receipt e os mesmos objetos de socket; a fixture futura deverá usar a nova entrada de handoff.

## Evidência limitada

Teste Linux em `node:22.23.5-bookworm`, com `--init`, bind somente leitura e `--network none`:

```sh
docker run --rm --init --network none --pids-limit 128 -e POSTA_V5_ISOLATED_FIXTURE=1 --mount type=bind,src=/private/tmp/posta-021-v5-systemd-first-fixture-20261204,dst=/workspace,readonly --workdir /workspace node:22.23.5-bookworm python3 -B -m unittest tests.spool_closed_handoff_test tests.spool_closed_peer_test tests.posta_supervisor_spool_closed_v5_test tests.spool_closed_inventory_test -q
```

Resultado final: **42 testes, zero falhas, zero skips** em `/run` descartável do contêiner. Oito casos novos usam os quatro objetos socket originais dentro de `SupervisorSpoolClosedPair` e seu receipt interno: handoff único, B fechados, A entregues ao mesmo monitor, recusa da segunda transferência com A imediatamente fechados, `pair.close()` direto/idempotente, falha antes/depois do take, pré-validação do construtor, falha de probe/poll e erro injetado no primeiro `close` sem abandonar o segundo A. O nono caso percorre o construtor real do par, `offer`/`ack`/`accepted`, receipt e handoff à instância real do monitor; o check de owner systemd/release permanece sintético. A execução intermediária antes de corrigir o segundo take teve 39 testes, zero falhas e um skip; a revisão encontrou que A ainda ficavam abertos no monitor após `pair.close()` e o patch final corrige isso. O verificador da fixture inspeciona a fase e os objetos do receipt, mas não há produtor selecionado da release/cgroup nem autenticação dos cinco processos. Este ensaio não executa probes pós-exec do par real nem é prova de composição V5.

Hashes SHA-256 dos arquivos centrais deste recorte e do par original:

| Fonte | SHA-256 |
| --- | --- |
| `scripts/posta_supervisor_spool_closed_monitor.py` | `f131bc978853c52d6d99cf1a11b7fbf932ef4750bc3ba4bc7c3e681d06fe4bd7` |
| `scripts/posta_supervisor_spool_closed_pair.py` | `39b3f979d20d7caf56d0a184e17fd1c751ec707258ee1bec647a88b1233f74bf` |
| `tests/spool_closed_handoff_test.py` | `9e3be8b08a044b4a2cc4ba8d65b09a18d50bb9ac340cd44052f3d72adcf12b81` |
| `tests/spool_closed_peer_test.py` | `0a4ac41844f879d71ccd5c4bf9295bfd0f7448c9be95b59936f1c7c7f4977a61` |

## Gates e limites

- `npm run lint`: PASS, seis infos existentes; `npm run typecheck`: PASS; `npm run build`: PASS.
- `npm test`: 2.351 testes, 2.205 PASS, 146 skips, zero falhas. A suíte Node iniciou antes do último ajuste Python de `pair.close`; os testes Linux focados foram repetidos sobre o hash final.
- `npm run test:python`: primeira execução teve 21 erros `authority v2 dispatch unavailable` em 885 testes, com `tests/` da nova worktree em GID 0 em vez do GID efetivo 20. `chgrp staff tests` alterou somente metadado local; as duas repetições passaram com 887 testes, 133 skips e zero falhas. A última execução usou os bytes finais de produção; o caso Linux extra entrou depois e foi executado no Docker acima. Log local `/tmp/posta-021-v5-handoff-python-finalhash-20261204.log`, SHA-256 `1b8fb0110df4e90ee26b0457157a62f4e8c359f8693b7dcd9f9e78e94a95fd7e`.
- `git diff --check`: PASS após editar os bytes finais.
- A primeira tentativa de lint/typecheck/build retornou código 127 porque a worktree nova não tinha `node_modules`; o symlink local ignorado para o `node_modules` da integração permitiu executar os três gates. Nenhuma dependência foi versionada.

O bloqueio da fixture completa é verificável no código integrado: `ReleaseVerifier.verify_starting_process()` recusa população acima de três PIDs (`scripts/posta_supervisor_release_v2.py:466`); `RoleProfileV2.role_identity()` exige exatamente três no coordenador (`scripts/posta_supervisor_role_profile_v2.py:524`); o baseline declara `candidateV5:false` e `selectionAllowed:false`; `launcher_process_population`, `verify_bootstrap_topology`, `verified_spool_peers` e `operation_scope_spool_material` são chamadas sem produtor selecionado. Não há bundle/launcher/entrypoint/manifest/policy V5 de cinco processos nem policy de FD por fase revisada. Este recorte não fabrica esses artefatos e não chama o coletor diagnóstico para aprender allowlist.

**Resultado:** GO somente para re-review desta contenção local de handoff. BLOCK para cinco processos sob systemd, hashes de release V5, inventário estrutural autenticado, `mode(runtime)` positivo, AC1–6, grants, ACK/2xx, `DeleteMessage`, AWS, deploy e envio. V4 permanece sem alteração de código.
