# Story 0.2.1 — pin de fontes em fixture Linux fechada

**Decisão de desenvolvimento:** recorte parcial do [primeiro gate de composição](../architecture/spool-v5-first-real-composition-gate-20261204.md). A fixture é somente local, sem rede, backend, autoridade ou envio. `candidateV5:false`; `selectionAllowed:false`. Ela **não** prova cinco processos ou uma release V5.

## Exercício reproduzível

`tests/linux/run-spool-v5-source-graph-fixture.py` copia seis fontes V5 existentes e um filho descartável para diretório privado root:root 0700. Grava manifest canônico 0400 com lista exata, hashes e flags de não seleção. O verificador usa uma âncora SHA-256 passada separadamente, abre arquivos com `O_NOFOLLOW`, exige owner/mode/nlink, compara bytes e identidade antes/depois e não aceita entradas extras. O filho executa Python com `/proc/self/fd/35`, carrega as seis fontes por FDs 40–45 e então anuncia `READY`; o pai compara argv, executável, FDs abertos, inodes, hashes, startTick e pidfd. O filho é apenas um importador de fixture; nenhum serviço Posta é iniciado.

Comando no worktree local, com Docker `node:22.23.5-bookworm`, `--init`, `--network none`, `--pids-limit 64` e mount de fontes somente leitura:

```sh
docker run --rm --init --network none --pids-limit 64 --mount type=bind,src=/private/tmp/posta-021-v5-composition-20261204,dst=/workspace,readonly --workdir /workspace node:22.23.5-bookworm python3 -B tests/linux/run-spool-v5-source-graph-fixture.py
```

**Resultado:** PASS para 7 fontes, seis módulos carregados pelo filho, âncora errada, processo errado, mutação de bytes, restauração dos mesmos bytes com metadados alterados, entrada extra e symlink recusados. Manifest gerado pela própria fixture: SHA-256 `e932c8ef110e34cb3586e497ef2415c49c759c3d3240fcf94c0a40322203b415`. Fonte do ensaio: SHA-256 `c2fcf1118e6c65d65307a93ea6d0fbfdcbd94ac4998aba6750689d62235bf39e`. A âncora gerada localmente comprova coerência interna, **não** confiança em uma seleção externa.

## Lacunas para o próximo gate

- Nenhum manifest/loader V5 selecionado incorpora essa âncora. O empacotador corrente continua `candidateV5:false` e o selo `AuthenticatedStartingOwner` segue sem call site.
- O filho é de fixture; não é o launcher Python Posta. Não foram observados cinco processos, bootstrap/receipt original em systemd, FDs completos por fase, handoff A/B ou probes pós-exec.
- A verificação de origem da fixture não implementa `verify_bootstrap_topology`, `verified_spool_peers`, `operation_scope_spool_material` ou resposta positiva `mode(runtime)`. Policy de FD interno Node permanece sem revisão/seleção.
- Nenhum grant, scope, ACK/2xx de persistência, `DeleteMessage` ou mensagem externa ocorreu.

**Próxima decisão:** @architect/@qa devem revisar este recorte antes de integrá-lo. O gate de cinco processos e a seleção V5 permanecem BLOCK.

## Gates e File List

| Gate | Resultado | SHA-256 do log local |
| --- | --- | --- |
| `npm run lint` | PASS, seis infos existentes | `3f808a17592a55e5350f54a1119e40352a6b21003281af913ea965d90e8d455c` |
| `npm run typecheck` | PASS | `809ef3abe4a6d21938a073d6e19ae7a489347937b99131a3ee1ed12ce36dadb5` |
| `npm run build` | PASS | `dd143af80b5ea73be488ac84806203f97c23e5584311970f8e8d3fd03d4155c7` |
| `npm test` | 2.356 testes; 2.210 PASS, 146 skips, zero falhas | `7c661e03c4b70112b15f97acb444a87281bb89c50bcc9cb01cd27eb4ab8b6959` |
| `TMPDIR=/Users/pedroaugusto/t npm run test:python` após ajuste de grupo local | 910 testes; 153 skips, zero falhas | `da15982846cba984576dfa49c415dd1529fef0ed0718113d2a623b41f5ded7ce` |

Os logs estão em `/private/tmp/posta-v5-source-{lint,typecheck,build,npm,python-rerun}.log`. A primeira suíte Python terminou com 21 erros no ledger de teste porque o diretório `tests/` da worktree nasceu no grupo `wheel`, diferente do GID efetivo `staff` exigido por `posta-authority-v2-dispatch-openat.py`. O `chgrp staff tests` mudou só metadado local; 26 testes focados passaram (5 skips), e a suíte completa acima passou. Log do primeiro erro: `/private/tmp/posta-v5-source-python.log`, SHA-256 `eb4a52ce7d1b940cf15920599150f730adfebfee257baae4ac77f6e56162d429`. Nenhum verificador foi relaxado.

- `tests/linux/run-spool-v5-source-graph-fixture.py`
- `docs/qa/story-0-2-1-v5-source-graph-fixture-20261204.md`
- `docs/stories/0.2.1.story.md`
