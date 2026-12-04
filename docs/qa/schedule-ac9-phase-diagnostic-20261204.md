# AC9 — tempos de preparação, trabalho e resposta HTTP

**Estado:** diagnóstico local da Story [1.2](../stories/1.2.story.md), ainda `Draft`; `ac9Accepted:false`. A base `ed2e90e` foi exercitada com contatos sintéticos em Docker Node 22.23.5, UID 0, `--network none`, sem AWS, provedor ou email. O código produtivo não mudou. O [workload existente](../../tests/bench/schedule-compact-http-workload.mjs) passou a registrar três intervalos do driver e uma linha do tempo dos heads **observados pelo monitor**, sem alterar o fluxo de publicação, autoridade ou prova.

## Método e resultados

Comando: `docker run --rm --network none --user 0 --pids-limit 64 --memory 2g -v <worktree>:/workspace:ro -v <node_modules-local>:/workspace/node_modules:ro -w /workspace node:22.23.5-bookworm node tests/bench/schedule-compact-http-workload.mjs --reviewed-identity-0018 3 129`. A [saída JSONL integral](schedule-ac9-phase-results-20261204.jsonl) e o stderr ficaram em `/tmp/posta-ac9-phase-current-20261204.{jsonl,stderr}`; SHA-256: `65275c67b43d782caf86a4dc82177f903a2faccadfc58585a9eb00e2eeadcde3` e `5d125a593c28be912ecc5735d688e5c5ae94f0beeab41bd2a0b5e983d8497bc8`. O stderr contém só o aviso experimental do SQLite.

| Contatos | Preparar até `ready` | `ready` até commits esperados | Concluir e encerrar | Total | Pausa máxima do monitor | Resultado |
| ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 3 | 2.373 s | 22.824 s | 2.770 s | 27.967 s | 6.303 s | 5 commits de agenda, 4 de controle; `completed:true`, sem timeout de sonda. |
| 129 | 16.424 s | 115.516 s | 33.492 s | 165.432 s | 23.907 s | 7 commits de agenda, 4 de controle; `completed:true`, **quatro sondas com timeout de 60 s**. |

Com 129 contatos, o maior tempo observado foi 35,721 s para sessão (HTTP 200), 47,502 s para GET de descadastro (404), 52,225 s para cancelamento (200) e 60,001 s para feedback, relatório, pausa e retomada (uma falha por timeout em cada uma dessas quatro sondas). Houve apenas três amostras por rota; não interpretar `p95` calculado pelo harness como percentil estável. O GET de descadastro e o POST de feedback permanecem `implemented:false` nesta composição e seus status 404/503 não provam recebimento de intenção ou evento. `completed:true` certifica só que o número esperado de commits de agenda foi observado; **não** satisfaz AC9.

O monitor de 50 ms registra head e contagens depois que o event loop volta a executar; sua linha do tempo não é timestamp de commit nem de início de fase. A preparação inclui fixture e processo filho; o trabalho inclui publicação e sondas simultâneas; o encerramento inclui drenagem das requisições. Aplicação e coordenador compartilham processo nesta fixture, ao contrário da topologia produtiva. As cifras são duas execuções locais, sob carga compartilhada, e não estimam latência produtiva nem percentis. A rodada anterior de 129 contatos em [registro histórico](schedule-publish-http-20261203.json) levou 99,066 s e também mostrou pausas longas; não é comparação A/B por diferenças de código, ambiente e sondas.

## Fronteira do custo e próximo recorte

O [perfil de CPU do controle HTTP](queue-ac9-cpu-profile-20261203.md) identificou reconstrução e prova repetidas em `queue.result`. O resultado é dividido em blocos de 2.048 bytes por [`operational-queue-controls.mjs`](../../server/intake/operational-queue-controls.mjs) e [`operational-application.mjs`](../../server/operational-application.mjs), enquanto o canal FD7 limita o frame de resposta a 4.096 bytes em [`operational-domain-channel.mjs`](../../server/intake/operational-domain-channel.mjs). Uma resposta sintética de 28.307 bytes exigiu 14 pedidos sequenciais; cada pedido passa por provas de sessão/índice, snapshots e observação da autoridade. Esse perfil é de **controle com audiência editorial ampliada**, não mede custo interno de cada lote de materialização; não atribuir as pausas de 129 contatos apenas ao controle.

O próximo ensaio precisa separar aplicação/coordenador em processos, medir dentro da fixture os tempos de `initial`, cada `batch`, `publish`, readset/catálogo, observação externa e resposta por bloco, e sondar sessão, descadastro, webhook e controles durante a audiência sintética grande prevista no AC9. Marcar início/fim por identidade de operação e head confirmado, com logs apenas de fase, duração, contagem e digest, sem contato/payload. Incluir perda de fence, revogação, troca de root, expiração de sessão entre blocos e resposta perdida nos testes negativos. O orçamento e o protocolo de FD7, ou a passagem de uma prova entre `await`s, exigem decisão de @architect e QA; aumentar bloco, cachear proof ou manter transação aberta durante espera não é ajuste local seguro. Se uma fase síncrona dominar, dividir seu trabalho em commits menores exige preservar certificado/readset e revalidar autoridade antes de cada continuação. Até que sondas implementadas respondam sem timeout em baseline reproduzível, **AC9 permanece aberto**.

### File List

- `tests/bench/schedule-compact-http-workload.mjs`
- `tests/bench/schedule-compact-http-child.mjs`
- `docs/qa/schedule-ac9-phase-diagnostic-20261204.md`
- `docs/qa/schedule-ac9-phase-results-20261204.jsonl`
- `docs/stories/1.2.story.md`
