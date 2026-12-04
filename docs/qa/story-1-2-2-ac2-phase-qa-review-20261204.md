# QA independente — segundo incremento AC2 da Story 1.2.2

**Base:** `b2ee065ca4f18d5bf1deb2ebc41fc6eda0cf3975`, em worktree QA isolada. **Decisão:** GO para integrar o diagnóstico local parcial com o oráculo QA adicional; BLOCK para concluir AC2, AC9, ingressos, release ou produção. A Story 1.2.2 permanece `Ready` somente local; a mãe 1.2 permanece `Draft`.

## Revisão de fronteira

- O diff do candidato abrange apenas `tests/` e `docs/`; `git diff b2ee065^ b2ee065 -- server bin packages .aiox-core` é vazio. A codificação, a sequência e o orçamento de frames FD7 no código operacional não mudaram.
- Os SHA-256 dos dois módulos produtivos conferem com os pins integrais no loader: `operational-main-coordinator-context-engine.mjs` = `a592f18a9fa1dadf3dc6e9822b7a2a34b887128fc2ffe188536482c343beeb2f`; `schedule-materialization-v2.mjs` = `b74633792229805d9938ade2025494db55a856205ca9d9c2933e71c6a0c9396d`. O loader só modifica o texto carregado no processo de fixture e exige ocorrência única de cada trecho. O teste negativo de drift passou.
- A posição de `selection-read` precede a espera `observeHead`; `readset-roots`, catálogo e preparo ocorrem depois da observação e de nova transação no código pinado. `step` vem de `prepareScheduleMaterializationV2`, distinguindo `initial`, `batch` e `publish` dos passos compactos. `step-execute-inclusive` contém subfases e não pode ser somado ao readset.
- O traço FD7 marca falha de callback/IPC como condição sticky e invalida o resultado final. O negativo injetado mantém os cinco commits de agenda, perde um evento, imprime `diagnosticValid:false` e encerra com código não zero, sem replay do frame.

## Reprodução e contraprovas

Ambiente: Docker Linux `node:22.23.5-bookworm`, `--network none`, 64 PIDs, 2 GiB, aplicação/coordenador em processos separados, FD7 AF_UNIX de fixture. `node_modules` da integração foi montado somente leitura. Sem AWS, SES, provedor ou envio.

`python3 -m unittest tests.schedule_separated_socket_test -v` passou nos três casos dirigidos: positivo, falha de callback e drift da fonte. Reproduzi separadamente `python3 tests/bench/run-schedule-separated.py --reviewed-identity-0018 3` e o mesmo comando com `129`. Rodei os dois checkers nos dois JSON próprios:

| Contatos | FD7 | Marcas internas | Agenda/outros | Amostras | Resultado |
| ---: | ---: | ---: | ---: | ---: | --- |
| 3 | 80 | 62 | 5/4 | 16 | completo, sem timeout, `diagnosticValid:true` |
| 129 | 80 | 78 | 7/4 | 16 | completo, sem timeout, `diagnosticValid:true` |

Em ambas as rodadas, os 80 eventos FD7 formaram 20 sequências com quatro pontas e digest igual. O oráculo QA novo exige chaves exatas, headSource coerente, `observeHead` confirmado, relações entre contagens internas, quatro leituras de materialização por passo, pares preparo/execução com mesmo digest e ausência de bytes sensíveis. Os 129 contatos produziram um par para `initial`, `batch` e `publish`. Descadastro 404 e webhook 503 continuaram `implemented:false`/`ingress-absent`; controles implementados responderam 200. `externalMessagesSent:0` é marcador da fixture fechada, não métrica de provedor; `ac9Accepted:false` nos dois resultados.

SHA-256 dos JSON próprios não versionados: 3 contatos `82764858f201f9d8290446cc5b953eb97562c6249274c8517fc4f85d5cf2630f` em `/private/tmp/posta-122-ac2-qa-3.json`; 129 contatos `4cbc847951d8ca3bb2070ccd6875e5719238f68044f15e18496ea0571ad15235` em `/private/tmp/posta-122-ac2-qa-129.json`. A reprodução de 129 contatos também passou o oráculo sobre o artefato do autor, mas o veredito usa os JSON próprios.

**Finding QA-122-AC2-01, resolvido no teste integrado deste parecer:** o checker do candidato aceitava um JSON com uma marca interna `selection-read` removida, digest de execução trocado ou `headSource` adulterado. Adicionei `tests/bench/qa-check-schedule-ac2-phases.py` e o liguei ao teste dirigido. Contraprovas com marca removida, campo `contact`, digest errado e fonte de head errada foram recusadas. O teste dirigido agora exercita marca ausente e digest errado; o negativo de campo sensível FD7 já existia.

Uma repetição do teste dirigido mostrou que o total de leituras de seleção pode variar com o interleaving das sondas. O primeiro oráculo QA, que fixava 62/78 marcas, rejeitou uma execução válida; foi substituído por igualdade entre seleção, observação, roots e catálogo e por contagens de preparo, execução e materialização vinculadas aos commits. Os totais da tabela são observações dos JSON próprios, não uma exigência estável do contrato. A relação atual detecta perda isolada, mas não prova que nenhum grupo completo de marcas foi omitido; AC2 permanece parcial.

## Limites para aceite

AC2 segue parcial: não há observação pós-commit atribuída a todos os passos, custo exclusivo de todas as provas nem identidade/head completa ao longo da cadeia. As durações incluem custo do loader, tracing e IPC; relógios monotônicos de processos diferentes não são alinhados. Ainda faltam negativos de fence/FD6/root/sessão/resposta perdida, revalidação de elegibilidade, invisibilidade staged, marcador único e ingresso implementado. Os tempos de 3/129 e duas sondas por rota não demonstram responsividade representativa. Este GO não autoriza otimização de protocolo, operação real ou envio.

## Gates e arquivos QA

O handoff do autor registra lint, typecheck, build e `npm test` 2.210 PASS/146 skips/zero falhas no commit examinado; o Python geral passou após correção ambiental de grupo do diretório de testes. Nesta revisão, o teste Linux dirigido e duas rodadas 3/129 foram reproduzidos. `git diff --check` passou. Não repeti a suíte integral porque o risco novo está coberto pelos testes dirigidos e contraprovas de artefato.

- `tests/bench/qa-check-schedule-ac2-phases.py`: oráculo QA estrutural de fases internas.
- `tests/schedule_separated_socket_test.py`: invoca o oráculo e recusa marca e digest adulterados.
- `docs/qa/story-1-2-2-ac2-phase-qa-review-20261204.md`: parecer e limites.
- `docs/stories/1.2.2.story.md`: resultado QA e File List, sem promoção de lifecycle.
