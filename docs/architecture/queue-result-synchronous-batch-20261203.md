# Batch síncrono específico de queue.result — candidato, 03/12/2026

Story 1.2/AC9; base `7136658af6f2999d2a3b3b5313436fe6ada4fa7b`. Implementação e provas somente na worktree `codex/posta-queue-result-batch-20261203`. Não seleciona geração, não altera AWS e não conclui AC9.

## Decisão e fundamento

O [perfil CPU](../qa/queue-ac9-cpu-profile-20261203.md) concentra custo em snapshots de catálogo/raízes/índices e fences repetidos dentro de cada prova de resultado. A [tentativa anterior descartada](../qa/queue-ac9-http-residual-20261203.md) suprimiu reconstrução JSON redundante e não mostrou ganho consistente. Este candidato preserva as duas reconstruções e compartilha somente o snapshot de raízes durante uma chamada síncrona, específica e sem callback de SQL.

`withMainQueueResultReadBatch` abre um batch privado, exige transação ativa sem escopo de escrita/compactação, reconstrói o snapshot completo e o compara ao head esperado. Chama apenas `proveOperationalQueueResultInBatch`. O token vive no WeakMap do gateway e não sai do dispatcher. Ao terminar, reconstrói outro snapshot completo, confere raiz/schema/counters e revoga o batch em `finally`. São dois snapshots por prova e quatro por resultado confirmado, conforme teste instrumental.

## Invariantes preservadas

- Cada leitura mantém provas autenticadas de linha, cardinalidade/ausência, multiplicidade, catálogo exato e indexCatalogHash já selecionado. O batch não dispensa prova de nenhum item do readset.
- Sessão, usuário e tenant são comprovados no início e no fim; operação completa, entidade, controle e linhagem de runtime continuam no mesmo readset.
- Fences síncronos continuam sendo chamados. `total_changes()` e `PRAGMA data_version` são conferidos durante o batch e no fechamento. Escrita seguida de rollback na mesma conexão invalida a prova mesmo com raiz final igual.
- Nenhum batch atravessa `await`, observação da autoridade ou troca de transação. `finishOperationalQueueResult` mantém prova independente após observação/FD6 e compara request, identidade, raiz, schema, usuário e imagens. O receipt de resultado continua de uso único.
- O schema histórico conhecido mantém o fallback existente; prova ausente/corrompida não seleciona fallback. Erros e bytes/offset/digest conservam o helper anterior.
- Não há cache entre chunks, alteração de wire protocol, índice novo, alteração de catálogo ou nova autoridade. O pacote de código ainda exige hashes de release atualizados pelo fluxo normal.

`data_version` dentro de uma transação SQLite não é prova autônoma de exclusão de escritor externo: a exclusão continua dependendo do fence e da autoridade já existentes. O batch é uma otimização dentro dessa mesma confiança; não amplia a admissão produtiva.

## Verificação e evidência exploratória

20 testes dirigidos Node 22/Linux passaram: readset legado/QA, batch de materialização, quatro contraprovas novas e integração operacional FD7. As contraprovas cobrem token falso, callback/getter não admitido, escopo de escrita, aninhamento, fence assíncrono/revogado, escrita+rollback, limpeza após falha e uso único. Os 19 testes Python de pacote do coordenador passaram, incluindo bundle real. Lint sem erros/warnings novos, typecheck e build passaram. A primeira tentativa de `npm test` em Linux foi interrompida por montagem readonly (`py_compile` exige `__pycache__`) e dependência Workerd instalada para Darwin, não por falha comprovada do recorte. A suíte completa foi reiniciada nativamente em Node 26.14.0 suportado: **2.230 total, 2.136 PASS, 94 skips, zero falhas**, em 287,781 s. Skips específicos de plataforma continuam fora desse aceite, com os 20 dirigidos Linux executados separadamente. O primeiro build nativo também precisou resolver os links das dependências da worktree antes de passar.

Comparação exploratória HTTP/FD7, com profiler V8 idêntico e 1.000 entradas **editoriais**, mas somente um contato e nenhum job publicado:

| Rodada | Código | Primeiro controle (ms) | Replay (ms) | Relatório vazio (ms) |
| --- | --- | ---: | ---: | ---: |
| A1 | base | 16452 | 16156 | 302 |
| B1 | candidato | 5796 | 5406 | 305 |
| B2 | candidato | 5480 | 5212 | 268 |
| A2 | base | 20933 | 22416 | 336 |
| A3 | base | 20509 | 20002 | 298 |

Todas responderam HTTP 200 e 28.307 bytes para primeiro controle/replay. **Havia outras suítes locais concorrentes**, identificadas depois das primeiras rodadas. Portanto estes números são exploratórios, sem comparação estatística ou extrapolação para 15 mil jobs. Registro de ambiente, hashes, ordem e logs em [JSON do experimento](../qa/queue-result-batch-20261203.json). Os perfis brutos internos não foram preservados neste ensaio; os logs TAP foram. As cinco rodadas permanecem como histórico exploratório; a comparação coordenada está registrada abaixo.

A compatibilidade histórica e o ciclo completo já têm cobertura executada neste candidato em `tests/queue-result-operational-0018.test.mjs`: os dois perfis 0017/0018 passam pelo executor, o supervisor é revogado durante `observeHead`, o HTTP/FD7 conserva bytes no replay, e expiração/concorrência durante observação recusam o resultado com retry autorizado posterior. Os cinco casos Linux passaram no grupo adversarial; não se infere isso dos skips da suíte nativa. Os logs dos gates estão comprimidos e identificados por hash no JSON.

## Comparação coordenada concluída

Janela UTC **20:43:37–20:46:18**, após confirmação de término das suítes dos dois colegas e da suíte nativa deste candidato. Código congelado em `f034cdeb202d4fe96904678b7ed2e91999cd5d9e`; imagem Linux/arm64 Node 22.23.5, UID 0, rede desligada, 2 CPUs, 3 GiB, pids-limit 128, profiler V8 ativo nos dois modos. Não houve outra suíte deliberada do projeto nessa janela; serviços de fundo e o host físico compartilhado continuam como limite. Cada container foi removido ao terminar. Ordem A/B: **A4, B3, B4, A5, A6, B5**.

| Rodada | Código | Primeiro controle (ms) | Replay (ms) | Relatório vazio (ms) |
| --- | --- | ---: | ---: | ---: |
| A4 | base | 18490 | 18093 | 298 |
| B3 | candidato | 5918 | 5508 | 309 |
| B4 | candidato | 5620 | 5549 | 282 |
| A5 | base | 17486 | 17259 | 280 |
| A6 | base | 17468 | 17232 | 295 |
| B5 | candidato | 5710 | 5469 | 289 |

Mediana de primeiro controle **17.486 → 5.710 ms (−67,35%)**; replay **17.259 → 5.508 ms (−68,09%)**. Faixas de replay: base 17.232–18.093 ms, candidato 5.469–5.549 ms. Relatório vazio: mediana 295 → 289 ms, insuficiente para afirmar um ganho fora do recorte. Todos os testes HTTP concluíram com 200 e 28.307 bytes em primeiro controle/replay. A equivalência exata de conteúdo vem dos testes de contrato/FD7, não apenas dessa contagem de bytes.

O ganho foi consistente nessas três rodadas por modo, sem intervalo de confiança nem extrapolação para produção. O [JSON](../qa/queue-result-batch-20261203.json) preserva comandos completos, início/fim de cada rodada, código de saída, hashes do controle e candidato, logs e resumo. Esta evidência admite revisar/integrar a otimização local; **não aceita AC9**. Continuação necessária: workload de contatos/jobs grandes e sondas da story, mantendo transporte real/fixture explicitamente separado.

## Reprodução e sequência até AC9

1. Reservar janela local sem outras suítes/cargas deliberadas e registrar imagem, CPU/memória, versão Node, hashes e início/fim. A ausência de suíte não significa isolamento físico do host. Comparar pelo menos três execuções por modo em ordem alternada; manter profiler ou ausência dele idênticos. Usar `BENCH_AUDIENCE=1000 node --test tests/benchmark-queue-residual.benchmark.mjs` em Node 22/Linux, UID 0, rede desligada. Para A, montar os dois módulos originais de `git show 7136658:<path>` sobre os do candidato; demais arquivos/dependências idênticos.
2. Admitir o candidato somente com equivalência de bytes/erros/provas, nenhuma autorização obtida após revogação, ausência de writes e redução consistente sem regressão material nas operações fora do recorte. Mediana e dispersão descrevem estas rodadas, não são metas novas para AC9. QA independente e gates gerais precedem integração.
3. Exercitar o workload existente com **contatos reais sintéticos**: `node tests/bench/schedule-compact-http-workload.mjs --reviewed-identity-0018 3 129`, depois 1.000 e 15.000. Manter base/candidato, runtime e limites equivalentes. Separar preparação da fixture, prova inicial, primeiro lote, último lote/publicação, primeira resposta e resposta completa dos controles. O harness atual possui orçamento global de 240 s incluindo setup e timeout de 60 s por HTTP; qualquer ampliação para diagnóstico deve ficar explícita e igual nos dois modos, nunca converter timeout em sucesso.
4. Registrar todos os status/erros e latências de sessão, descadastro, webhook, inspeção, pause/resume/cancel/replay e relatório, mais event-loop delay, quantidade de lotes/jobs, head/commits, reservas e duplicações. Mostrar respostas durante a materialização, não apenas após o marcador final. Revalidar cancelamento/revogação entre lotes e recuperação após confirmação perdida.
5. AC9 só pode ser avaliado com audiência grande materializada em lotes e as sondas concorrentes exigidas pela story. Este batch elimina trabalho repetido de um resultado; não resolve sozinho preparação inicial, GET report, custo proporcional ao tamanho da entidade por chunk, transporte real da autoridade ou processo produtivo separado. Não inferir latência de 15 mil pelo caso editorial de 1.000.

## Falha fechada e pendências

Qualquer divergência de raiz/schema, alteração de conexão durante batch, fence inválido, token/receipt reutilizado, transação encerrada, prova incompleta ou mudança pós-observação interrompe o resultado. Nada é publicado ou reenfileirado por esta API. Continuam pendentes o workload grande de AC9 e a admissão/seleção operacional própria da Story 1.1/0.2.

**QA independente posterior:** revisão estática e dinâmica deram PASS para integração local. Nove testes em Node 22/Linux passaram, incluindo fallback 0017 pelo executor, revogação durante `observeHead`, expiração, concorrência e equivalência de bytes HTTP/FD7. O QA conferiu 27 hashes e as seis rodadas A/B; a mediana do replay de 1.000 entradas editoriais caiu de 17.259 para 5.508 ms. A revisão não executou 15 mil jobs nem concluiu AC9, autoridade operacional, admissão ou envio.
