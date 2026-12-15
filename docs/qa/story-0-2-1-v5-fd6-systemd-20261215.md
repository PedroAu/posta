# Story 0.2.1 · FD6 no início do launcher sob systemd · 15/12/2026

**Lote D · diagnóstico privado dos AC1–3 e 6.** A [story](../stories/0.2.1.story.md) permanece em andamento. A prova termina antes da aquisição dos pares. Ela não seleciona release nem satisfaz o [corte completo até accepted](../architecture/spool-v5-real-launcher-handoff-next-cut-20261204.md).

## Avanço observado

A [prova anterior](../../tests/linux/run-spool-v5-launcher-population-systemd.py) verificava a população de uma unit com `/bin/sleep`. O novo ensaio executa dois serviços Python de teste sob PID 1 systemd. O supervisor e o coordenador usam os nomes e cgroups esperados. O coordenador roda sem capabilities, com UID/GID 28631. O supervisor executa como root no contêiner privado.

O launcher abre o socket com `posta_intake_coordinator_openat._open_operation_scope`, confere o supervisor, posiciona o canal em FD6 e aguarda a resposta sem helpers. O supervisor constrói `AuthenticatedStartingOwner` para o peer capturado. A política de teste exige o executável, argv, unit, identidade e descritores 0, 1, 2 e 6 do launcher. O coletor existente revalida o cgroup singleton. O adaptador `closed_scope_server` e o servidor de operações reais processam os frames com `converged=False` durante toda a sessão.

Só há negociação de launcher em recovery sintético. O parser V5 exige admissão fechada e valida o formato da geração. O cliente confere boot, invocações, digest da fixture e digest do pedido de recuperação. O supervisor revalida o processo no segundo pedido, depois que o launcher termina de consultar o systemd. O teste exige fechamento do socket da sessão e do listener, ausência de escopo, sucesso das duas units e remoção do socket ao pará-las.

| Cenário | Resultado |
| --- | --- |
| `runtime` | Launcher V5 negociado. Solicitação de runtime encerra a sessão sem resposta positiva. |
| `main` | Launcher V5 negociado. `begin recovery-barrier` encerra a sessão sem escopo. |
| `spool` | Launcher V5 negociado. `begin spool-recovery-barrier` válido no codec de recuperação encerra a sessão sem escopo. |
| `extra-pid` | Filho extra observado no cgroup. Recusa da identidade antes da negociação. |
| `extra-fd` | Cópia de FD6 em FD29 observada no processo. Recusa antes da negociação. |

## Evidência reproduzível

- [x] `sh tests/linux/run-spool-v5-fd6-systemd.sh` passou três vezes nos arquivos finais. Cada execução usou contêiner descartável, rede desativada, namespace de cgroup privado e sete arquivos somente leitura. A imagem local `posta-systemd-fixture:20261202` foi verificada por digest, sem download. O contêiner requer SYS_ADMIN e SYS_PTRACE e usa seccomp sem filtro para executar o systemd e inspecionar os processos. Os serviços aceitam apenas AF_UNIX.
- [x] Uma cópia temporária com bytes alterados em `posta_supervisor_spool_closed_v5.py` falhou na verificação do digest antes da importação, sem iniciar as units. O launcher de teste é pinado pelo script externo. Os seis módulos e o interpretador são conferidos antes da carga.
- [x] `python3 -I -B -m unittest discover -s tests -p 'posta_supervisor_spool_closed_v5_test.py'` passou 12/12. `node --test tests/operational-supervisor-spool-closed-v5.test.mjs` passou 3/3. `sh -n` passou.
- [ ] @qa verificar de forma independente os pins, os pontos de observação e os cinco cenários. Os gates do conjunto permanecem separados.

O digest do manifesto de teste foi `5722b646d24b61dbe46bd832256f0a485f17adb7d9cb336a9c72e8d459260b85`. O SHA-256 do entrypoint foi `3fbe7dd46d5dc34ae4fc7087d95ace34470f2a5f1b1f7c73534b416f7c7db0c6`. Esses valores identificam exclusivamente esta fixture.

## Limites e sequência

O perfil de teste implementa a verificação local de origem, policy e processo para o singleton. A cadeia de release V5, o verificador operacional e a policy de cinco processos ainda não foram implementados neste recorte. O cliente usa a abertura real do canal e um entrypoint de teste próprio. Não executa o `main()` do launcher selecionado. Os serviços de diagnóstico, ingresso e certificado estão indisponíveis no perfil de recuperação. Não houve abertura de banco, transporte de credenciais, ACK, grant, chamada ao provedor ou alteração da seleção V4.

- [ ] Integrar o perfil de fixture à seleção própria do launcher V5 e vincular a identidade autenticada à instância original do par antes de receber os direitos. Provar `accepted` e EOF antes do primeiro fork. A prova de cinco processos, inventário por fase, monitor e handoff continua separada. Até lá, manter bloqueada a negociação positiva de runtime.

## File List

- `tests/linux/run-spool-v5-fd6-systemd.sh`
- `tests/linux/spool-v5-fd6-systemd.py`
- `docs/qa/story-0-2-1-v5-fd6-systemd-20261215.md`

## Revalidação após a correção do inicializador

Os hashes acima correspondem ao lote D. Com a correção de fechamento dos descritores rejeitados, o entrypoint passou a `1bafd4670597fc3697e4a67869474be2d7353022a9a58bfbfcd1100bfeffba35` e o manifesto a `d48cd739b714a037ff951fa9f55118dbd2a21c60627dac8cb42f28e237c73439`. Em 15/12 às 16h49, os cinco cenários passaram de novo, com três negociações e nenhuma concessão.
