# Story 1.2.2 — segundo diagnóstico local de fases AC2

**Estado:** handoff de desenvolvimento para revisão independente. Story 1.2.2 segue `Ready` somente para diagnóstico local, Story mãe 1.2 segue `Draft`; `ac9Accepted:false`. Este ensaio não habilita tick produtivo nem envio.

## Fronteira e método

- Worktree isolada baseada em `fca3d7a`, fixture Linux `node:22.23.5-bookworm`, Docker `--network none`, 64 PIDs, 2 GiB, aplicação e coordenador em processos separados, FD7 AF_UNIX de teste, `NODE_ENV=test` e `POSTA_TEST_SLICE=1`. Dependências locais montadas somente leitura; sem AWS, SES ou provedor. `externalMessagesSent:0` é marcador da fixture, não medição do provedor.
- `tests/bench/ac9-schedule-phase-loader.mjs` confere SHA-256 integral dos dois módulos de origem e trechos únicos antes de instrumentar **somente os bytes carregados no processo de teste**. Qualquer drift encerra a fixture. O loader não altera arquivos produtivos, protocolo, orçamento FD7, transações ou prova. A função `record` somente lê relógio monotônico e adiciona metadados a um array em memória; o IPC desse array ocorre no shutdown, após o loop.
- `step` vem da decisão `prepareScheduleMaterializationV2`, não do `operationKind`. `step-execute-inclusive` mede a chamada completa e inclui subfases; somar seus tempos aos de readset duplicaria custo. `selection-read`, `readset-roots`, `readset-catalog` e `readset-materialization` são leituras temporizadas; `observeHead` é a espera remota após o rollback. O head registrado é observação, não timestamp de commit. Tempos monotônicos de processos distintos não são alinhados.
- O callback FD7 agora registra falha sticky imediata ou assíncrona de IPC, faz flush diagnóstico antes de enviar estado e põe `diagnosticValid:false`/exit 1 quando o traço falha. Não reenvia frame/solicitação para completar o traço. O teste dirigido chama o oráculo QA de 80 eventos, 20 sequências, quatro pontas e allowlist, além de recusar campo sensível e evento removido.

## Evidência sintética

Comandos: `python3 -m unittest tests.schedule_separated_socket_test -v` e `python3 tests/bench/run-schedule-separated.py --reviewed-identity-0018 129`, ambos dentro do container fechado; o último resultado foi verificado com `python3 tests/bench/qa-check-fd7-diagnostic.py /private/tmp/posta-122-ac2-129-20261204.json`. No teste dirigido, 3 contatos: 80 eventos FD7, 20 sequências, checker positivo e negativos de campo `token` e evento removido; callback injetado: 79 eventos, `diagnosticValid:false`, exit 1 e os 5 commits esperados sem replay. A contraprova de drift de hash também é parte do teste dirigido.

| Contatos | Estado | Commits agenda/outros | Eventos FD7 | Marcas internas | Duração instrumentada |
| ---: | --- | ---: | ---: | ---: | ---: |
| 3 | dirigido positivo PASS | 5/4 | 80 | inclui `initial`/`publish` | não usado como baseline |
| 129 | `completed:true`, `timedOut:false`, `diagnosticValid:true` | 7/4 | 80 | 78 | 112.650 ms |

No caso 129, as 78 marcas incluem 9 leituras de seleção, 9 esperas `observeHead`, 9 capturas de roots, 9 descrições de catálogo, 28 leituras de materialização e 7 pares preparo/execução. `initial`, `batch` e `publish` têm um par cada, com mesmo digest de operação no par. Os tempos inclusivos de execução foram 19.143 ms, 1.307 ms e 1.158 ms, respectivamente. São amostras com custo do loader/IPC; não são baseline, percentil estável ou prova de responsividade AC9. O artefato de 129 contatos tem SHA-256 `c6775a7c7b0e8a1098dee045f2b83f250e246f6bfcbfb4cdef74c9f030896d86` e está em `/private/tmp/posta-122-ac2-129-20261204.json`.

Os ingressos de descadastro e webhook retornaram `404`/`503` com `implemented:false` e classificação `ingress-absent`; os controles implementados responderam 200. Nenhum desses status demonstra durabilidade do ingresso faltante. O monitor do coordenador teve pausa máxima de 23.749 ms na rodada grande; a aplicação teve 29,691 ms. O caso possui só duas amostras por rota.

## Limites e gates

Ainda faltam a observação pós-commit atribuída a cada passo, custo exclusivo de outras subfases de prova, identidade/head ao longo de toda a cadeia, negativos de fence/FD6/root/sessão/resposta perdida, revalidação de elegibilidade e invisibilidade staged/marker único. AC2 permanece parcial; AC4–6 e AC9 não estão aceitos. O loader e as sondas alteram os tempos medidos. Nenhum resultado deste handoff comprova autoridade real, prontidão AWS/SES, ingresso durável ou operação em produção.

Gates finais: Docker dirigido **3/3 PASS após o pin integral** (positivo, callback injetado e source drift); 129 contatos + checker PASS; `npm run lint` PASS com seis infos preexistentes; `npm run typecheck` PASS; `npm run build` PASS; `npm test` 2.356 testes, 2.210 PASS, 146 skips, zero falhas; Python geral 912 testes, 757 PASS, 155 skips, zero falhas. `git diff --check` PASS.

A primeira execução Python geral teve 21 erros concentrados no ledger antes do fluxo: a worktree nova criou `tests/` com grupo `wheel`, enquanto o processo tinha `egid=staff`; os subdiretórios temporários herdaram `wheel` e o teste os recusou. `chgrp staff tests` ajustou somente metadado local sem diff; o módulo afetado passou em 26 testes (21 PASS, 5 skips) e a repetição integral passou. A rodada de 129 contatos precedeu a adição do pin hash ao loader; as fontes produtivas e os trechos instrumentados são os mesmos, e o teste positivo/negativos foi repetido depois do pin. O pin comprova a fonte examinada pela fixture, não a release produtiva.

### Fontes pinadas e File List

- `server/intake/operational-main-coordinator-context-engine.mjs`: `a592f18a9fa1dadf3dc6e9822b7a2a34b887128fc2ffe188536482c343beeb2f` (somente leitura).
- `server/intake/schedule-materialization-v2.mjs`: `b74633792229805d9938ade2025494db55a856205ca9d9c2933e71c6a0c9396d` (somente leitura).
- `tests/bench/ac9-schedule-phase-loader.mjs`: `5c3c01a38eab5f9ec0427d9b61270ffd0004e78608d2416cd76ea0b04d6eeed1`.
- `tests/bench/separated-fd7-fixture.mjs`: `1385178da9536d2b3bba00793aefc0a3e770724205c44534b5666b4f850d82f6`.
- `tests/bench/schedule-separated-application.mjs`: `bbb4ef815c5560381a4a3c92c0e21a0a920ce6fd3435132b17e1ade4f5edfa79`.
- `tests/bench/schedule-separated-coordinator.mjs`: `25230a2a272860236c0d2617f01fb6ad00e7306b615fb2d03562eef0dcc4e1f7`.
- `tests/bench/schedule-separated-http-workload.mjs`: `17eac4647bfcc5a78632b28eb6e852285515d571657843456d536d28be0d8d86`.
- `tests/bench/qa-check-fd7-diagnostic.py`: `202bdf2ea58a86cadfd86ee21795b693ac44cda2c179867aec12f5ea70258940`.
- `tests/schedule_separated_socket_test.py`: `0d8d5f426ddedb1473a12dc2efa06cf2ca579eca35939bcd8c206e24369fd9ab`.
- `tests/bench/ac9-schedule-phase-loader.mjs` — loader pinado de fixture.
- `tests/bench/separated-fd7-fixture.mjs` — falha sticky/flush diagnóstico.
- `tests/bench/schedule-separated-application.mjs`, `tests/bench/schedule-separated-coordinator.mjs`, `tests/bench/schedule-separated-http-workload.mjs` — emissão e coleta de metadados/estado.
- `tests/bench/qa-check-fd7-diagnostic.py`, `tests/schedule_separated_socket_test.py` — oráculos positivo e negativos.
- `docs/stories/1.2.2.story.md`, `docs/qa/story-1-2-2-ac2-phase-handoff-20261204.md` — checklist, File List e limites.
