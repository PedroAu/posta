# Story 0.2.1 — primeiro gate da composição V5 fechada

**Decisão @architect, 04/12/2026.** Base local `c181766`. **GO para implementar um ensaio de cinco processos com bootstrap e monitor reais, mantendo FD6 fechado; BLOCK para `mode(runtime)`, seleção de release V5, AC1–6 e qualquer grant/ACK/envio.** Complementa a [emenda de posse FD29/30](spool-v5-channel-ownership-amendment-20261204.md), o [handoff de topologia](spool-v5-topology-and-fd-proof-handoff-20261204.md) e o [contrato de normalização epoll](spool-v5-epoll-sdev-normalization-candidate-20261204.md). Não substitui suas provas.

## Lacuna verificada no código integrado

`SupervisorSpoolClosedPair` e `SpoolClosedPeerMonitor` já carregam receipt original, handoff one-shot, probes e monitoramento idle. `closed_scope_server` reconhece spool e recusa `begin`. Porém `spool_closed_verifier` ainda não tem implementação selecionada: `launcher_process_population`, `verify_bootstrap_topology`, `verified_spool_peers` e `operation_scope_spool_material` são **chamadas sem produtor concreto**. O comparador `compare_exact_inventory` é puro e não lê `/proc`, source, cgroup ou fdinfo. O diagnóstico Node usa `-e` e entrega `epollWatchFds`/`syntheticRole`; não é o bundle V5 nem o schema de `epollWatchTargets` do comparador. O baseline content-addressed empacota o entrypoint atual e declara `candidateV5:false`/`selectionAllowed:false`. Portanto nenhum desses artefatos autoriza responder `mode(runtime)` por mock, aprender policy da primeira fotografia ou selecionar V5.

## Menor incremento executável por @dev

1. Criar **somente uma variante de fixture fechada** de launcher/entrypoint/policy/manifest, com hashes dos bytes efetivamente executados e helpers locais sem backend. Selecioná-la apenas no systemd Linux isolado com bases SQLite falsas. V4 e sua release continuam separados. Não instalar no host.
2. Percorrer `launcher-authenticated → offer → ack → accepted → fork/exec` com a instância original do `SupervisorSpoolClosedPair`. O supervisor é dono único dos A29/A30; Node mantém slots passivos, helpers recebem B29/B30. Durante esta fatia, FD6 pode responder apenas à fase launcher. Uma solicitação runtime fica sem resposta positiva até completar as provas abaixo; falha fecha a geração.
3. Antes do handoff, manter os A sob posse do par original. Após o inventário estrutural do item 4 e `take_supervisor_channels`, **o chamador deve assumir os A no mesmo bloco de contenção**: construir `SpoolClosedPeerMonitor` com aquele par e o verificador selecionado, ou fechar ambos A e invalidar a geração em qualquer erro entre handoff e construção. `pair.close()` deixa de ser dono dos A após o handoff. No teardown normal, monitor fecha A; verificar zero cópias remanescentes em supervisor, Node, helpers e filhos extras. Não aceitar um dicionário de sockets reconstituído.
4. Implementar primeiro a **observação estrutural sem grant** do verificador: cinco PIDs exatos e seus PID/startTick/PPID/UID/GID/cgroup/InvocationID/source/argv; quatro endpoints originais com holders por fase antes e depois de fechar B no supervisor; FD3/4/31 e opcionais selecionados; todos os FDs de cada processo, sem filtrar desconhecidos. Repetir identidade antes/depois do snapshot. FD interno do Node precisa de papel e contagem de policy revisada por fase; o coletor não pode produzir uma allowlist automaticamente. Para epoll, capturar cada linha `tfd` com seu próprio `sdev/ino`, normalizar `sdev` pelo perfil ABI revisado e comparar `(device,inode)` com o papel atual; número `tfd` sozinho não serve. Snapshot incompleto, classe não decidida ou `anon_inode` indistinguível mantém runtime indisponível.
5. Com os A transferidos uma vez ao monitor, executar dois probes pós-exec com credenciais dos helpers pinados, conferir idle e inventário novamente. Um `verified_spool_peers()` futuro deve retornar somente PIDs/UID/GID efetivamente repinados; não receber bool/callback do Node. A conexão com `operation_scope_spool_material` e a resposta `mode(runtime)` pertencem ao **próximo** gate após a tabela de papéis/contagens ser congelada e revisada. Mesmo nesse próximo gate, todos os `begin` spool permanecem `refuse` sem `scopeId` ou grant.

**Oráculos focados deste incremento:** falha em cada fronteira acquire/offer/ack/accepted/fork/exec/handoff/monitor/probe fecha os quatro endpoints e a sessão; processo ou FD extra, alias, peer trocado, B retido no supervisor, A abandonado entre handoff/monitor, watch com identidade divergente e byte tardio bloqueiam. Cinco processos e os peers corretos são necessários para o gate local; não provam autoridade externa, exclusão host-wide ou release operacional. O relatório deve registrar hashes, fase, contagem completa por papel, variantes recusadas e ausência de `mode(runtime)`, scope/grant, ACK/2xx, `DeleteMessage` e envio.

## Limite de release

O ensaio acima destrava a revisão da **tabela de papéis de uma combinação normal concreta**. Recovery, opcionais não observados e operações futuras permanecem indisponíveis até entradas próprias. Integrar o comparador ao supervisor exige captura autenticada, policy fixa, rechecagem e revisão @qa/@po; um retorno `True` da fixture não é verificador. Seleção V5 no host, SourceCut, ingresso 2xx, ACK e envio continuam bloqueados pelas Stories 0.2/1.1/1.2 e por gates operacionais próprios.

## Verificação focada do contrato existente

No `node:22.23.5-bookworm`, sem rede e com o worktree somente leitura, a suíte focada passou com **32 PASS/1 skip** quando o contêiner foi iniciado com `--init`. A mesma suíte sem `--init` teve quatro falhas porque o supervisor da fixture virou PID 1: um wrapper de diagnóstico descartável expôs `SO_PEERCRED=(1,0,0)` e a guarda existente do helper rejeitou `expected[0] <= 1`. A guarda **não foi relaxada**. Essa diferença é do harness; não constitui prova de cinco processos, FD6 runtime ou verificador real. A suíte wire/inventário isolada passou **20/20** também sem `--init`.

Comandos da suíte peer e logs locais (o prefixo `docker run` é idêntico nas duas execuções, exceto `--init`):

```sh
docker run --rm --network none --pids-limit 128 --mount type=bind,src=/private/tmp/posta-021-v5-next-architect-20261204,dst=/workspace,readonly --workdir /workspace node:22.23.5-bookworm python3 -B -m unittest tests.posta_supervisor_spool_closed_v5_test tests.spool_closed_peer_test tests.spool_closed_inventory_test -v
docker run --rm --init --network none --pids-limit 128 --mount type=bind,src=/private/tmp/posta-021-v5-next-architect-20261204,dst=/workspace,readonly --workdir /workspace node:22.23.5-bookworm python3 -B -m unittest tests.posta_supervisor_spool_closed_v5_test tests.spool_closed_peer_test tests.spool_closed_inventory_test -q
```

Logs: `/tmp/posta-021-v5-peer-architect-20261204.log` e `/tmp/posta-021-v5-peer-architect-init-20261204.log`, respectivamente. Ambos são evidência local descartável, fora do commit.

### File List

- `docs/architecture/spool-v5-first-real-composition-gate-20261204.md`
- `docs/stories/0.2.1.story.md`
