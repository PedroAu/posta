# Story 0.2.1 — QA independente do checkpoint V5 `6254abe`

04/12/2026. Revisão em worktree isolada sobre `6254abe3afd26305391d58b5d7e2fe595f3ec18f` (base `f0565cc`), à luz da [emenda de posse](../architecture/spool-v5-channel-ownership-amendment-20261204.md), do handoff de topologia/FD `8bc2245` (`docs/architecture/spool-v5-topology-and-fd-proof-handoff-20261204.md`, ainda em branch separada neste checkpoint) e da [Story 0.2.1](../stories/0.2.1.story.md). O parecer arquitetural `cb9ff64` sobre `ab509a0` foi consultado; esta execução testou o patch posterior, sem atribuir a ele os resultados do commit anterior.

## Vereditos separados

- **GO para integrar somente os protótipos locais não selecionados** do checkpoint, mantendo a Story 0.2.1 em `Ready` para implementar a fatia fechada. O diff altera apenas a story e 13 fontes/testes novos; não altera policy, manifesto de release, launcher, unit ou FD6 operacional. As provas abaixo são de transporte e parsers, com verificador de processos sintético.
- **BLOCK para seleção V5 e aceite de AC2/AC5** (e, por consequência, AC1–6 funcionais). Falta compor e capturar a release/argv/bundle reais de cinco processos sob systemd, autenticar o verifier/monitor no ciclo do supervisor, fechar o inventário de FDs internos do Node e executar a matriz adversarial sobre a composição selecionada. Sem grant spool, ingresso, ACK operacional, `2xx`, `DeleteMessage` ou envio.

## Contraprovas reproduzidas

Execução Linux descartável: imagem `node:22.23.5-bookworm`, `--init --network none --read-only --pids-limit 64`, `/tmp` e `/run` em tmpfs, fontes somente leitura e somente capacidades `SETUID`, `SETGID` e `KILL` para a fixture de supervisor root e helper UID 1000. Com `POSTA_V5_ISOLATED_FIXTURE=1` e `POSTA_V5_DIAGNOSTIC_FIXTURE=1`, `python3 -B -m unittest tests.spool_closed_peer_test tests.spool_v5_fd_diagnostic_test -v` terminou **14/14 PASS, zero skips/falhas**.

| Oráculo | Evidência no teste | Resultado e limite |
| --- | --- | --- |
| Receipt original e consumo único | `test_bootstrap_acquire_ack_with_synthetic_process_verifier` | Pares originais, quatro rights ordenados, B fechado, monitor de mesma geração/objeto aceito uma vez; geração/objeto trocado e segunda passagem recusados. `_owner` e verifier da fixture são sintéticos. |
| `accepted` e EOF | `test_accepted_waits_for_terminal_close_and_rejects_extra_rights` | Não retorna antes do fechamento; duplicata e rights extras recusados. O launcher real ainda não faz fork/exec nesta prova. |
| Geração, monitor e par fechado | `test_monitor_rejects_cross_generation_and_revokes_when_pair_closes`, `test_monitor_rejects_duplicated_endpoint_before_probe` | Geração divergente e endpoint duplicado recusados; `pair.close()` revoga a inspeção seguinte. O patch faz `_fresh()` revalidar `_check_monitor_receipt` em cada inspeção. |
| Rights, replay e byte tardio | `test_rejected_ancillary_rights_are_closed_by_supervisor`, `test_offer_decoder_requires_exact_rights_and_closes_rejected_fds`, `test_wrong_sender_pid_and_extra_ancillary_or_frames_fail`, `test_monitor_probes_both_then_revokes_on_late_idle_data` | Rights instalados em mensagem rejeitada são fechados; cardinalidade/credenciais/frames ruins falham; byte tardio em idle revoga. Sem vigilância no loop operacional real. |
| Coletor FD | `test_synthetic_phases_are_redacted_and_never_enable_selection` | Contrato sintético redigido; `candidateBundle`, `selectionAllowed` e `allowlistGenerated` são `false`. Usa `node -e`, não o bundle/argv V5. |

Tentativas iniciais Linux falharam por parâmetros da contenção: `no-new-privileges` impedia a troca para UID 1000; sem `--init`, o processo root da fixture era PID 1; sem `KILL`, o teste não conseguia encerrar launcher UID 1000. Nenhum arquivo do produto mudou para corrigir a fixture. O comando final acima passou. Os testes V5 de parser/adaptador Python e regressão do scope V4 passaram **28/28** em Linux; testes Node focados passaram **3 PASS/2 skips** (os skips já declarados pelo teste V4).

## Gates e preservação do caminho V4

- `npm run lint`: exit 0, seis infos existentes, zero erros; `npm run typecheck`: exit 0; `npm run build`: exit 0.
- `npm test`: **2.294 testes, 2.199 PASS, 95 skips, zero falhas**, exit 0.
- `npm run test:python`: primeira execução no Mac, 843 testes, 21 erros em `posta_authority_v2_dispatch_openat_test`, 107 skips. Todos os 21 ocorreram na criação do ledger: a worktree local tinha `tests/` com GID `wheel` (0) e o ledger exige GID igual ao processo (`staff`, 20). Ajustado somente o grupo local de `tests/` para `staff`; módulo afetado repetido com **26 testes, zero falhas, cinco skips**. Suíte completa repetida com `TMPDIR` privado/canônico: **843 testes, 107 skips, zero falhas**, exit 0. O primeiro run não foi PASS; o segundo fechou o gate.
- `git diff --check f0565cc..6254abe`: exit 0. Busca por imports/uso V5 fora dos arquivos novos e testes não encontrou ponto de ativação no launcher, policy, release, unit ou FD6 V4. O diff de 14 caminhos inclui a story e 13 arquivos de protótipo/testes, sem alteração nesses componentes operacionais. A regressão V4 focada (`posta_spool_scope_protocol_test.py`, `posta_supervisor_operation_scope_test.py`, `operational-supervisor-session.test.mjs`) passou nos testes ativos; isso não substitui a prova da composição V5.

## Pendências para mudar o BLOCK

Compilar os bytes/argv efetivos do perfil candidato e observar os cinco processos, seus holders e todos os FDs nos marcos preexec, bootstrap, Node/SQLite, runtime e teardown; capturar identidade de PID/startTick/cgroup, pins e closed generation antes/depois das decisões. Integrar monitor/receipt ao supervisor de leitor único, manter inspeção de idle antes do FD6, testar falhas de peer, duplicata, corrida ACK/fork/exec, crash/reabertura e V4 em fixture systemd. Qualquer FD não classificado ou fase não observada permanece sem allowlist e sem seleção. Este parecer não autorizou AWS, banco real, grants ou envio.
