# Story 1.2.2 — recorte arquitetural do segundo diagnóstico AC2

**Base examinada:** `fca3d7a` (integração local). **Decisão:** GO para instrumentação apenas na fixture Linux de processos separados, com loader de teste e comparação exata dos trechos substituídos; qualquer drift da fonte invalida o ensaio. Esta decisão não altera o protocolo FD7, o orçamento dos frames, a autoridade ou o código operacional em disco. A Story 1.2.2 segue `Ready` apenas para diagnóstico; a mãe 1.2 e AC9 seguem abertos.

## Pontos de medição

1. Em `executeOperationalScheduleTick`, medir a preparação de decisão e a espera de `state.client.observeHead` separadamente. A primeira leitura de head ocorre em `BEGIN`/`ROLLBACK`; a espera externa só começa depois do rollback. Após a espera, uma nova transação e uma nova inspeção conferem head e raízes antes de enumerar e preparar. O loader não deve mover essas fronteiras nem carregar prova, receipt ou transação através da espera.
2. Classificar `initial`, cada `batch` e `publish` pelo `step` devolvido por `prepareScheduleMaterializationV2`, jamais apenas por `operationKind`: `schedule-stage` também abrange `certify`, `revalidate` e outros passos. Medir separadamente decisão/preparo, execução do passo em `executeMainOperation` e observação de head; a duração total é inclusiva, de modo que subfases não devem ser somadas a ela.
3. Distinguir custo de catálogo/readset (`captureMainCheckpointV2ReadRoots`, `describeMainCheckpointV2ReadRoots`, leitores autenticados de `schedule-materialization-v2.mjs`) de custo da mutação. Cada marca é síncrona e registra somente nome fixo de fase, duração, contagem, digest da operação e head observado. Não emitir conteúdo de campanha, contato, token, payload, SQL ou proof bytes.
4. O evento FD7 continua marcando leitura/escrita de frame; o head vindo do monitor da aplicação e o head lido pelo coordenador depois do frame são **observações**, não timestamps do commit. Relacionar eventos por sequência e digest, sem usar relógios monotônicos absolutos de processos diferentes como se tivessem a mesma origem.

## Perda de evento e resultado do ensaio

O `catch` vazio em `separatedFd7` permite perder um evento e ainda imprimir `completed:true`. Na fixture, falha do callback deve registrar uma condição diagnóstica sticky e produzir resultado final inválido. Se o frame já foi escrito, não repetir a operação para completar o traço: a consequência do frame é incerta para o observador. O oráculo independente exige lista exata de campos, quatro pontas por sequência e contagem esperada dos casos 3/129; evento ausente ou campo sensível recusa o artefato. O canal IPC e o tracing acrescentam custo e podem alterar a duração, portanto nenhuma cifra instrumentada é baseline ou aceite de responsividade.

## Gate de revisão

A evidência deve mostrar comandos, ambiente Linux sem rede, hashes das fontes e artefatos, identidade/step de cada fase, contagem e digests, e oráculos positivos/negativos para falha de callback, perda de evento e campo sensível. Uma fase interna não localizada deve ficar `unmeasured`, sem receber duração inferida do driver. Também permanecem separados os negativos de fence, FD6, root, expiração e resposta perdida, a revalidação do publish e a responsividade dos ingressos implementados. `externalMessagesSent=0` e `ac9Accepted:false` em todo resultado.

**Fonte:** Story 1.2.2 AC2 e AC6; ADR-019, seções de integração supervisionada, compromisso incremental e readset autenticado; `server/intake/operational-main-coordinator-context-engine.mjs`, `server/intake/schedule-materialization-v2.mjs` e fixture `tests/bench/schedule-separated-*.mjs` na base examinada.
