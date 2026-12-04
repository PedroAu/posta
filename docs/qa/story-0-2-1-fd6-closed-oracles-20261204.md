# Story 0.2.1 — matriz QA candidata para FD6 spool fechado

**Estado:** oráculos para a [Story 0.2.1](../stories/0.2.1.story.md), ainda `Draft` e PO `NO-GO` para `Ready`. Esta matriz separa recusas reproduzíveis no perfil main V4/codec spool atuais das provas que exigem o futuro perfil integrado. Não implementa grant, issuer SourceCut, ACK, `DeleteMessage`, remoção de barreira ou envio. Fonte: [ADR-021](../architecture/decisions/ADR-021-corte-autenticado-ingresso-replay.md) e [contrato de autoridade spool](../architecture/spool-authority-profile-contract-20261204.md).

## Oráculos reproduzidos no código atual

Comando: `python3 -m unittest discover -s tests -p 'qa_story_021_fd6_closed_test.py' -v` em Python 3.14.6, fixture local, **5/5 PASS**. O arquivo de teste usa mocks do servidor e policy fixture existentes; não abre socket, SQLite, host, AWS ou provedor. A suíte base já continha testes de parser, main e role profile; os cinco casos abaixo acrescentam a fronteira explícita da filha 0.2.1. O resultado não mede contenção de processos ou runtime integrado.

Gates separados nesta worktree: `npm run lint` (exit 0, seis infos), `npm run typecheck` (exit 0), `npm test` (2.282 testes, 2.188 PASS, 94 skips, zero falhas), `npm run build` (exit 0), e `python3 -m unittest discover -s tests -p '*_test.py' -q` (816 testes, 93 skips, zero falhas). A primeira tentativa Python falhou por falta de `node_modules`; após apontar para dependências locais, 21 casos de ledger ainda falharam porque diretórios temporários herdaram GID `wheel` do checkout, diferente do GID do processo. Ajustar o grupo **apenas do diretório `tests/` desta worktree** para `staff` fez os 21 casos passarem em execução focada e a suíte completa passar. Essa correção de ambiente não faz parte do commit nem demonstra topologia operacional. Logs finais locais: `/tmp/posta-021-qa-{lint,typecheck,npm-test,build,python-recheck}-20261204.log`.

| AC | Caso executado | Oráculo observado | Limite |
| --- | --- | --- | --- |
| 1, 3 | `test_main_v4_mode_cannot_negotiate_spool_and_main_begin_still_works` | Resposta `mode` V4 conserva `storeId=main`, sem `spoolDev`; frame spool no mesmo servidor falha sem novo scope/response; `consent-grant` main continua aceito. | Identidade/response são mocks; não há negociação spool integrada. |
| 1, 5 | `test_main_profile_rejects_spool_alias_and_caller_selected_identity` | Kind `spool-recovery-barrier` e campos extras `storeId`/`spoolDev`/`spoolIno` no frame main são recusados sem grant. | Não prova que todo begin spool será recusado pelo perfil novo; esse é gate futuro explícito. |
| 3, 5 | `test_spool_codec_recovery_refuses_persist_and_sourcecut_alias` | Quatro kinds parseiam no modo normal; recovery recusa `spool-persist`; `source-cut`, autoridade e identidade escolhidas no payload são recusadas. | Parser não autentica peer/fence, não emite scope nem autoriza `spool-recovery-barrier` como SourceCut. |
| 2 | `test_current_role_policy_rejects_unallocated_or_missing_helper_fds` | Policy legada rejeita FD29 acrescentado, FD24 ausente e FD25 extra no witness. | Não é inventário executável de todos os processos nem teste de colisão real de 29–31; mapa/peers/herança/manifest seguem decisão @architect. |
| 4 | `test_main_scope_close_revokes_and_blocks_further_poll` | Fechar scope main ativo emite `revoke` e o servidor fechado recusa novo poll. | Não exercita revogação spool, chamada remota em voo, resposta perdida ou fence real. |

## Matriz adversarial da futura fatia fechada

Cada caso abaixo exige um teste isolado, identidade de operação e contagens de respostas/grants. `0` significa ausência observável no harness; uma exceção isolada sem medir a saída não satisfaz o oráculo. Todos devem terminar sem ACK, `2xx` de ingresso, `DeleteMessage`, remoção da barreira ou envio.

| Prioridade / AC | Injeção e oráculo exigidos | Evidência ausente hoje |
| --- | --- | --- |
| P0 / 1, 5 | Main V4 e perfil novo recebem frame spool, versão antiga/extra, campo opcional, alias, frame duplicado/parcial e `mode` divergente. Main V4 preserva seus begins válidos; todo begin spool no primeiro incremento termina com **zero grants spool** e resposta fechada, inclusive com parser aceitando bytes sintaticamente válidos. | Perfil/release/negociação spool integrados e schema da resposta fechada. |
| P0 / 2 | Inventariar FDs em startup, recovery e teardown com opcionais 7/8/9/28/32/33 presentes e ausentes; injetar 29–31 ocupados, remapeados e herdados por helper errado, FD3/4 trocados, pin/release/argv/peer divergentes. Falhar antes de convergir e observar zero capability residual. | Mapa exato, peers, manifest e fixture de processos/FDs aprovados por @architect. A recusa de policy legada acima não substitui esse ensaio. |
| P0 / 3, 5 | Dois processos disputam begin main/spool e recovery; no primeiro incremento spool sempre recebe zero grants, main mantém no máximo um scope e nenhum frame de receiver escolhe DB ou autoridade. Recovery recusa persist; repetir request/operation/scope ID e end errado não cria novo scope. | Sessão única entre domínios, processo concorrente e perfil spool integrado. |
| P0 / 4 | Injetar EOF/FD6 perdido, troca de pid/InvocationID/inode/pin, fence revogado, timeout e frame parcial antes, durante e após await. A sessão fica revogada, nenhum novo begin recebe grant; commit/chamada incerta conserva `UNCERTAIN` e reconcilia o **mesmo** operation ID/head/journal, sem redispatch. | Fence comum e hooks de injeção de cada fronteira; o teste de `close()` atual só cobre revogação main explícita. |
| P0 / 4, 5 | Crash/reabertura e resposta perdida depois de commit main ou spool e antes da resposta; restore/ABA isolado de main, spool e pin. Reabertura não converte estado local antigo em grant; ausência de observação externa mantém fechado. | Autoridade/witness spool, pin independente, journal e cenário de recuperação da futura implementação. |
| P1 / 5, 6 | Mesmo com autoridade main e HMAC válidos, witness isolado ou lock cooperante, todos os begins spool continuam recusados até prova conjunta de autoridade `kind/storeId=spool`, witness e fence efetivo. `spool-recovery-barrier` nunca emite cut. `H_receipt`/`H_data` só se vinculam em T1; `H_applied` não é exigido em T0/T1 e só nasce em T3. | Gate separado de grants/SourceCut e oráculo de fase; não transformar este caso em licença para implementar issuer. |
| P1 / 6 | Regressões de main V4 normal/recovery, receiver V7–V8 e POST 503 sob fixture em processos locais; contar respostas e efeitos. Os gates `npm run lint`, `npm run typecheck`, `npm test`, `npm run build` e `npm run test:python` precisam ser registrados separadamente se houver mudança Python. | Runner/fixture integrada e relatório por AC; esta matriz executou apenas cinco negativos de módulo. |

## Decisão QA deste recorte

**GO para integrar matriz e cinco negativos; BLOCK para `Ready`, implementação de grant e aceite funcional AC1–6.** O perfil main V4 e o parser spool atuais não compõem o perfil `main+spool`; os testes locais demonstram recusas específicas, não autoridade, capacidade, retenção, processo real ou host. Para revalidar `Ready`, @architect deve decidir mapa FD/peers/sources/pin/manifest e o contrato de resposta fechada; @qa deve revisar casos e oráculos verificáveis para a release nova. A execução desses casos contra a release de cinco processos é gate de aceite após implementação, não pré-condição de `Ready`. A Story 0.2 mãe continua `Draft/NO-GO`.

### File List

- `tests/qa_story_021_fd6_closed_test.py`
- `docs/qa/story-0-2-1-fd6-closed-oracles-20261204.md`
- `docs/stories/0.2.1.story.md`
