# Story 0.2.1 — QA do primeiro gate de composição V5 fechada

Data: 04/12/2026. Revisão independente do contrato [primeiro gate V5](../architecture/spool-v5-first-real-composition-gate-20261204.md) em `8c0a5ab`, na worktree QA isolada. Confrontados [ADR-021](../architecture/decisions/ADR-021-corte-autenticado-ingresso-replay.md), [emenda de posse FD29/30](../architecture/spool-v5-channel-ownership-amendment-20261204.md), [handoff de topologia](../architecture/spool-v5-topology-and-fd-proof-handoff-20261204.md), [normalização epoll](../architecture/spool-v5-epoll-sdev-normalization-candidate-20261204.md), Story 0.2.1, código e logs locais.

## Decisões separadas

| Gate | Parecer QA | Fundamento |
| --- | --- | --- |
| @dev implementar o **primeiro ensaio fechado** em fixture Linux local | **GO documental** | O contrato descreve a sequência bootstrap original → `accepted` → fork/exec → inventário estrutural → handoff único → monitor/probes, com falha fechada e sem runtime positivo nesta fatia. A captura de cinco processos e FDs por fase tem oráculos verificáveis; os valores da policy ainda devem nascer da revisão do ensaio, nunca da primeira fotografia. |
| `mode(runtime)` positivo, seleção/instalação da release V5 e aceite AC1–6 da filha | **BLOCK** | Falta verificador selecionado, tabela revisada de papéis/contagens do Node/SQLite, captura real `sdev/ino`, prova de cinco processos no bundle/argv efetivo e negativos sobre a composição. Os protótipos não constituem esses resultados. |
| Grants spool, issuer SourceCut, ingresso 2xx, ACK, `DeleteMessage`, remoção de barreira ou envio | **BLOCK** | ADR-021 exige autoridade externa, witness, fence e cobertura causal em composição própria. A fatia V5 apenas observa topologia, e todos os begins spool seguem recusados; a Story mãe 0.2 permanece `Draft/NO-GO`. |

## Cotejo do contrato

| Requisito | Resultado QA |
| --- | --- |
| Posse FD29/30 | Alinha com a emenda: supervisor Python cria ambos pares, faz todo I/O nos A; Node guarda A29/A30 passivos; helpers recebem B29/B30; FD31 é pin spool. O receipt original, não um dicionário reconstruído, vincula criação, owner, geração e handoff único. O novo texto exige contenção imediata dos A entre `take_supervisor_channels` e monitor, inclusive em exceção. |
| Cinco processos e fases | Exige Node + quatro helpers no cgroup, PID/startTick/PPID/UID/GID/cgroup/InvocationID/source/argv, todos os FDs e holders de A/B antes/depois do closeB. É compatível com a máquina transitória do handoff; não converte ausência temporária de helper em runtime válido. O `exe` pinado e os metadados de release/manifest exigidos pelo handoff continuam aplicáveis embora a lista resumida do novo item 4 não repita `exe` literalmente. |
| FD6 e efeitos | Fase launcher pode seguir bootstrap; qualquer pedido runtime antes da policy revisada fica sem resposta positiva ou fecha a geração. Mesmo o próximo gate mantém `begin` spool em `refuse`, sem `scopeId`/grant. Isso é mais restrito que o caminho futuro do handoff e compatível com a ADR-021. Nenhuma autenticação local do par autoriza SourceCut. |
| Epoll e Node | Cada linha `tfd` deve fornecer seu próprio `sdev/ino`; `sdev` só entra no domínio de `fstat.st_dev` pela ABI revisada. Comparar apenas número de `tfd` reproduz o I1 de reuse. `anon_inode` indistinguível, captura incompleta e classe não decidida bloqueiam a policy; não aprender allowlist da fotografia inicial nem aceitar FDs extras genéricos. |
| Negativos | O roteiro cobre acquire/offer/ACK/accepted/fork/exec/handoff/monitor/probe, processo/FD extra, alias, B retido, A abandonado, peer errado, watch divergente e byte tardio. O relatório do @dev deve ligar cada injeção à revogação/fechamento dos quatro endpoints e FD6, zero `mode(runtime)` positivo, scope/grant, ACK/2xx, `DeleteMessage` e envio. |

## Evidência Docker e limite

Conferi os logs descartáveis `/tmp/posta-021-v5-peer-architect-20261204.log` e `/tmp/posta-021-v5-peer-architect-init-20261204.log` com os testes e guardas locais. Sem `--init`: 33 testes, **1 falha, 3 erros, 1 skip** nos casos com helper; com `--init`: 33 testes, **32 PASS/1 skip**. Em `tests/spool_closed_peer_test.py`, o processo de teste root cria o socketpair como supervisor sintético. Sem init, ele é PID 1; `scripts/posta-spool-authority-unix-peer.py` e `scripts/posta-spool-witness-observe-peer.py` rejeitam `SO_PEERCRED` com `expected[0] <= 1`, encerrando o helper e produzindo EOF/reset. O resultado com init sustenta a explicação ambiental, **sem relaxar a guarda**. Os 20/20 da suíte wire/inventário sem init são também apenas prova unitária. Nenhuma dessas execuções prova a release de cinco processos ou verificador real.

O diff `c181766..8c0a5ab` só acrescenta contrato e vínculo na Story; `git diff --check` passou. Não repeti suites amplas nem Linux porque não houve alteração de código e os logs focados, fonte das guardas e limites de fixture já discriminam a decisão documental. Não há evidência nova de execução no host.

## Próximo gate de QA

Revisar o ensaio @dev contra bundle, launcher, unit, policy e manifest efetivamente executados, com hashes, `exe`/source/argv pinados, cgroup real de cinco PIDs, inventário integral de supervisor/Node/helpers por fase, closeB/handoff one-shot, probes pós-exec, drift/FD extra/epoll, teardown sem cópia residual e V4 preservado. A tabela de papéis e contagens exige revisão antes de ativar `mode(runtime)` na fixture. Recovery e opcionais não observados requerem entrada própria.

**File List desta QA:** este parecer e `docs/stories/0.2.1.story.md` (seção `QA Results` apenas). Nenhum código de servidor, teste, release ou status foi modificado por QA. Sem AWS, push, banco real, grant, ACK ou envio.
