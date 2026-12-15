# Story 0.2.1 · FD6, aquisição e dois auxiliares spool sob systemd

**15/12/2026 · AC1–3, 5 e 6 · fixture fechada.** A [prova anterior](story-0-2-1-v5-fd6-systemd-20261215.md) terminava na negociação do launcher. Nesta variante, o servidor FD6 e o par do supervisor compartilham a geração e a identidade de partida. Os executáveis dos dois auxiliares spool rodam com descritores recebidos do par original. A verificação parcial **bloqueia o handoff e o runtime** em todos os casos.

## O que foi executado

- **AC1.** O script confere a imagem local e o entrypoint por SHA-256. A variante carrega a fixture anterior pelo hash conferido no disco `1bafd4670597fc3697e4a67869474be2d7353022a9a58bfbfcd1100bfeffba35`, também fixado pelo shell anterior. O valor difere do registrado no relatório anterior. A validação cobre o Python, as fontes, as duas units e os scripts dos auxiliares no manifesto de teste. A policy 9 está no entrypoint pinado. A seleção operacional permanece intacta.
- **AC1–2.** O supervisor cria `SupervisorSpoolClosedPair` e o servidor de operações real com o adaptador V5 na mesma thread. O peer do FD6 negocia launcher em recovery sintético. Antes de processar o acquire, a fixture associa a instância original de `AuthenticatedStartingOwner` ao par. Reconfere a sessão FD6, o peer, o processo singleton, a geração e a seleção nas verificações de proprietário. O adaptador de aquisição recebe quatro direitos por canal separado. Ele verifica `accepted` e EOF antes dos forks dos auxiliares. Consultas auxiliares ao systemd continuam usando subprocessos.
- **AC2.** O pai conserva as pontas A em FD29 e FD30. Após exec, `spoolAuthority` tem exatamente 0, 1, 2, 29, 34 e 35. `spoolWitness` tem exatamente 0, 1, 2, 30, 36 e 37. O supervisor confere duas vezes a população do cgroup e as identidades dos filhos, incluindo PID, início, PPID, UID/GID, invocação, papel, argv, origem do intérprete e do script. Compara dispositivo e inode das quatro pontas com o recibo original. O controle cobre os snapshots pós-exec. A herança transitória entre fork e exec não foi auditada.
- **AC3 e 5.** A chamada real de `take_supervisor_channels` falha por topologia incompleta ou divergente. Verificamos o fechamento das quatro pontas originais, sem monitor nem transferência dos A. O servidor processa FD6 com `converged=False`, encerra a sessão sem escopo e sem resposta positiva. O launcher encerra e recolhe os filhos, e a parada das units remove os sockets.

| Cenário | Resultado exigido |
| --- | --- |
| `runtime` | Duas pontas B corretas. Handoff recusado. Pedido de runtime termina em EOF. |
| `spool` | Mesma topologia parcial. O codec aceita o pedido de barreira em recovery. O servidor recusa o início sem grant. |
| `crossed` | As duas pontas B estão trocadas entre os auxiliares. A comparação com o recibo detecta a inversão. |
| `missing-witness` | Apenas a ponta de autoridade está no filho esperado. O verificador detecta ausência do witness. |
| `seal-replaced` | Outra instância autenticada para o mesmo processo não substitui o selo original. Recusa antes da oferta. |
| `alias` | Cópia de FD6 em FD28 após negociar o launcher. Recusa antes da oferta. |
| `wrong-generation` | A geração do par diverge da sessão. Recusa antes da oferta. |

## Barreira após exec

A revisão de @qa identificou uma corrida entre o fork e o segundo quadro FD6. Antes de enviar o quadro, o launcher agora exige EOF em um pipe CLOEXEC por filho e confirma que o processo está vivo, em espera, com argv, intérprete, fonte e conjunto exato de descritores pós-exec. O erro de exec produz um byte de falha. Os filhos compartilham um prazo de cinco segundos. Os snapshots do supervisor são uma segunda conferência independente. O ensaio não atesta disponibilidade de serviços externos.

## Evidência e pendências

- [x] `sh -n tests/linux/run-spool-v5-fd6-pair-systemd.sh` e três execuções de `sh tests/linux/run-spool-v5-fd6-pair-systemd.sh` após corrigir a corrida. Cada execução passou 7/7. Uma quarta execução em cópia temporária com atraso de 400 ms em cada filho antes do exec e hash próprio também passou 7/7. Quatro casos chegaram a accepted e EOF, três pararam antes da oferta. Imagem local `posta-systemd-fixture:20261202` pinada, rede desativada, systemd em PID 1, cgroup privado, SYS_ADMIN e SYS_PTRACE no contêiner descartável, seccomp sem filtro, fontes somente leitura. O supervisor usa UID 0. O launcher e os auxiliares usam UID/GID 28631 sem capabilities.
- [x] Entry SHA-256 `d6ad3ee04c557c33d347cc1df24ef00ca109b9a718a2f8b77abf13246ba88b51`. Manifesto `9df08af400f903012e76e7e72dce3b5250ed8a456e3be09be5f03b3e497ec83c`. Em cópia temporária, alterar a fonte do witness causou erro no digest antes de iniciar as units.
- [x] Regressões Linux sem rede em `node:26.14.0-bookworm` com `POSTA_V5_ISOLATED_FIXTURE=1` e `/run` descartável. As suítes Python `spool_closed_peer`, `spool_closed_starting_owner` e `spool_closed_handoff` passaram 13/13, 14/14 e 9/9. As suítes locais `posta_supervisor_spool_closed_v5_test.py` e `operational-supervisor-spool-closed-v5.test.mjs` passaram 12/12 e 3/3.
- [x] @qa revisou as janelas de aquisição, fechamento e herança e aceitou a correção local da barreira pós-exec. O verificador deste ensaio é deliberadamente parcial. Ele nunca aprova uma transferência. O launcher é de teste e usa a abertura FD6 e o decoder reais. Não executa o main operacional. O controlador Python, sem Node ou os dois auxiliares main, observa no máximo três processos no cgroup do coordenador.
- [ ] Completar o [corte arquitetural](../architecture/spool-v5-real-launcher-handoff-next-cut-20261204.md) com manifesto e seleção de release, perfis completos, FD3/4/31 físicos, inventário e fdinfo por fase, verificador estrutural, monitor e provas dos cinco processos. Nenhum probe, autorização, banco operacional, ACK de ingresso ou envio foi ativado. O AC4 e o aceite da story permanecem abertos.

## File List

- `tests/linux/run-spool-v5-fd6-pair-systemd.sh`
- `tests/linux/spool-v5-fd6-pair-systemd.py`
- `docs/qa/story-0-2-1-v5-fd6-pair-systemd-20261215.md`
