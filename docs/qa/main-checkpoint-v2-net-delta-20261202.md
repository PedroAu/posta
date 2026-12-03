# Deltas líquidos do checkpoint V2 — 02/12/2026

Recorte funcional/performance do @data-engineer; requer revisão independente. Não concede admissão ou aceite AC9.

## Algoritmo integrado

`applyPersistentRowNetChangesV2` mantém `applyPersistentRowChangesV2` serial intacto como referência. O gateway usa a variante líquida somente ao consumir os eventos já validados pela captura existente. Captura SQL, codec, nonce, sequência global, budgets e rollback do ledger não foram alterados.

Todas as imagens distintas tocadas, inclusive intermediárias com saldo zero, comprovam seu count inicial contra a mesma raiz autenticada, em multiprovas de até256 imagens. O kernel simula **cada evento na ordem original**, recusando count negativo, exclusão antes de inserção, overflow e excesso temporário de maxRows. Assim, um saldo final zero não encobre uma sequência inválida. Bytes originais, domínio HMAC, comparação contra colisão, multiplicidade e fences são preservados.

Somente após essa validação escreve o count final das imagens que mudaram, conferindo os caminhos atuais e atualizando raiz por CAS sob savepoint. Imagens com count inicial/final igual não reescrevem a árvore. Quando não existem imagens repetidas, chama o kernel serial original para evitar multiprova redundante. O índice distinctRows elimina deltas líquidos zero já validados pelo kernel primário; os dois índices ordenados originais conservam sua aplicação existente.

O caminho não introduz varredura de tabela de negócio ou await. Leituras de prova são pontuais/frontier IN, seguidas dos caminhos autenticados das folhas que efetivamente mudaram. Não mantém raiz autoritativa em JavaScript entre transações. Falha de fence mantém a regra existente de contenção/recovery, sem gravar cleanup sob autoridade perdida.

## Verificação

**17/17 PASS Node22.23.5**, container sem rede:14 testes de kernel/contadores/domínio e3 regressões selecionadas do executor (journal, morte de processo antes/depois do commit e rollback/savepoint). Teste funcional novo usa triggers SQL reais e REPLACE que colide com duas chaves, inclui duplicatas PKNULL e updates desfeitos em savepoint, e compara a raiz final com reconstrução física integral. Nenhum exercício de captura previamente bloqueado foi repetido.

No teste determinístico de300 mudanças sucessivas de contador,604 eventos: **156.436 alterações SQLite no serial contra518 no líquido**, com raiz/count/distinct idênticos. O teste atravessa mais de um lote de multiprova. Underflow e capacidade temporária continuam recusados mesmo com saldo final zero.

Lint/typecheck PASS, com aviso preexistente de teste concorrente fora deste recorte. `npm test` integral iniciado no handoff: **sessão60741**, log `/tmp/posta-net-delta-full.log`; não alegar gate geral concluído até seu resultado final.

## HTTP antes/depois

Mesmo harness e argumentos, Node22.23.5: `node tests/bench/schedule-compact-http-workload.mjs 3 129`. Driver de carga em processo separado; aplicação/coordenador no mesmo processo sintético. Autoridade e supervisor são fixtures. Dev congelou domínio/helpers/harness; não rodou testes pesados durante essas medições. Houve trabalho paralelo no import de provenance/materializer, que afeta preparação da fixture; isto e IDs sintéticos variáveis limitam a comparação como benchmark controlado.

| Medida | Antes | Depois |
| --- | ---: | ---: |
|3 destinatários, execução completa |15.749ms|15.608ms|
|129 destinatários, execução completa |141.506ms|137.787ms|
|129, maior atraso heartbeat |24.027ms|22.806ms|
|129, p95 HTTP schedule-inspection |24.053ms|22.819ms|
|129, head/reservas finais |7/7|7/7|

Ambas concluíram sem falha do executor. A melhoria global foi modesta, aproximadamente2,6%; outras validações continuam dominando. Os cinco probes tiveram8 amostras cada. Inspeção e descadastro retornaram404; sessão, feedback e controle de fila503. Quatro probes estão explicitamente marcados como não implementados pelo harness. Esses status **não comprovam funcionalidade operacional**, e o p95 não representa atendimento bem-sucedido das quatro operações exigidas por AC9. O campo `ac9Accepted` permanece false.

Uma medição adicional por fase no harness sintético anterior registrou finish do lote128 em2.553ms, contra4.623ms históricos após read-batch, e atraso do lote em4.334ms. É comparação diagnóstica histórica, não ensaio isolado: havia testes curtos concorrentes no início da rodada adicional. O ganho local não remove as varreduras/full-readset do caminho completo. Nenhum ensaio10k/15k ou implantação foi feito neste recorte.

Resultados JSONL brutos e hashes acompanham este relatório. Próximo passo: QA do kernel/integrador e resolução do readset completo sem perder provas, antes de novo ensaio AC9. Nenhum envio, AWS ou alteração operacional externa.
