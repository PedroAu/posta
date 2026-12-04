# Story 1.2.2 — primeiro incremento FD7 e sondas

**Estado:** diagnóstico local parcial. `externalMessagesSent=0`; `ac9Accepted:false`. Story mãe 1.2 permanece Draft. Este handoff não é aceite de AC9 nem habilita operação real.

## Ambiente e comando

Worktree isolada baseada em `f637c8a`; Docker `node:22.23.5-bookworm`, Linux, `--network none`, limite de 64 PIDs e 2 GiB. Fonte de dependências: `node_modules` da integração local, montado somente leitura. Aplicação e coordenador usam processos separados e socketpair AF_UNIX de teste. O launcher `tests/bench/run-schedule-separated.py` fixa `NODE_ENV=test` e `POSTA_TEST_SLICE=1`; não há AWS, SES, provedor ou envio. A rodada final de 3 contatos coincidiu com parte da suíte Node no host; a de 129 foi posterior. Serviços de fundo do host não foram isolados.

Para cada contagem, dentro do container: `python3 tests/bench/run-schedule-separated.py --reviewed-identity-0018 <3|129>`. Teste dirigido: `python3 -m unittest tests.schedule_separated_socket_test -v`. Gates no host: `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`.

## Instrumentação e limites

O transporte da fixture emite, por frame lido/escrito, sequência, operação validada por formato, SHA-256 do operationId, status, início/fim/duração monotônicos e papel do processo. Nas duas rodadas, o digest estava presente em todos os eventos. O registro não emite payload, sessão, contato, token ou frame. Os relógios monotônicos são locais a cada processo; seus valores absolutos não devem ser comparados entre processos. O coordenador anexa seu `context.status().headPosition` **após** o frame; a aplicação usa o último head visto no monitor do driver. Ambos são heads observados, não timestamps de commit. O callback de diagnóstico não altera a codificação, limite ou ordem FD7, mas sua execução e IPC podem afetar os tempos. Portanto os tempos são diagnóstico instrumentado, sem baseline de desempenho AC9.

Cada sonda registra status, duração bruta, erro/timeout e head observado. `404`/`503` com `implemented:false` recebe `ingress-absent`; isso não conta como responsividade ou durabilidade implementada. As amostras são pequenas e não estimam percentis estáveis. `completed:true` apenas confirma os commits esperados na fixture.

## Resultado sintético

| Contatos | Concluído | Timeout global | Commits agenda/outros | Eventos FD7 | Tempo total |
| ---: | --- | --- | --- | ---: | ---: |
| 3 | sim | não | 5/4 | 80 | 27.516 ms |
| 129 | sim | não | 7/4 | 80 | 114.867 ms |

Em 129 contatos, duas amostras por rota: sessão 200 até 325 ms; relatório 200 até 41.557 ms; pausa/retomada/cancelamento 200 até 54.403/54.740/55.077 ms; descadastro 404 até 28.264 ms e webhook 503 até 28 ms, ambos `ingress-absent`. O status 404 da inspeção aponta para operação sintética inexistente; não demonstra durabilidade. Não houve timeout nesta rodada, mas as esperas longas continuam lacuna AC9.

## Fronteira restante

O traço ainda **não mede** `initial`, cada `batch`, `publish`, readset/catálogo ou `observeHead` internamente. Não exercita negativos de fence, FD6, root, expiração, cancelamento, aprovação ou resposta perdida; não prova invisibilidade staged nem marker único. A fixture usa autoridade e supervisor de teste, sem peer/systemd ou ingresso real. Nenhuma transação ou prova produtiva foi alterada. O próximo incremento deve medir essas fases e oráculos antes da revisão independente de @architect, @data-engineer e @qa. Não há base para otimizar FD7, cachear prova entre awaits ou aceitar AC9.

## Gates e hashes

`npm run lint`: PASS, 6 informações preexistentes. `npm run typecheck`: PASS. `npm run build`: PASS. Teste Linux dirigido: 1/1 PASS. `npm test`: 2.356 testes, 2.210 PASS, 146 skips, zero falhas.

SHA-256 das fontes instrumentadas (versão do handoff):

| Arquivo | SHA-256 |
| --- | --- |
| `tests/bench/separated-fd7-fixture.mjs` | `ea7402022fa9e9f0ad8381feae4d4aa649d8b257ceebe5fbbcccbd811b54e721` |
| `tests/bench/schedule-separated-application.mjs` | `0eb41a47cc846499869c478f2680d5a6e6976528bc9de05d982411b9d034e71e` |
| `tests/bench/schedule-separated-coordinator.mjs` | `4eaa1cb1478e8270446f4411c5e6ba7a7ff0b38953addbe55f7217eb161dc3dd` |
| `tests/bench/schedule-separated-http-workload.mjs` | `50305c8ac8db8e3caed07e533a530e263a0bfa6528171494019dced2635765e6` |

JSONL final: `/private/tmp/posta-122-ac9-diagnostic-3-final.jsonl` SHA-256 `696d48a0c13f01f9ea126fb18a9e9e6f247a1585b778a16a9fc01c9188fa836d`; `/private/tmp/posta-122-ac9-diagnostic-129-final.jsonl` SHA-256 `9d4ebcdda3194344457485483bd4794e07fba26d48fcc49d83eb4059ad4b5632`. Logs locais de gates: `/private/tmp/posta-122-*.log`; eles e os JSONL não registram mensagem externa enviada.
