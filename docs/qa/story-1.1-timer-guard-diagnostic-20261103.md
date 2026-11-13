# Story 1.1 — Canário ampliado de instrumentação de timers

**Data:** 2026-11-03  
**Resultado:** diagnóstico local, `NOT_READY`; a release anterior não foi iniciada.

## Método

O script `scripts/rollback-full-instrumentation-canary.mjs` executou somente um programa sintético em uma imagem Docker local previamente identificada pelo digest `sha256:fc61ed42f67ea0842dca07de931d978d0aa0993ed96067edf990dad08ac1d015`, com `--pull=never`, rede `none`, filesystem raiz somente leitura, capabilities removidas e limites de processo/memória/CPU. Não monta workspace, banco operacional, credenciais ou socket Docker. A fixture SQLite é criada no `/tmp` do contêiner e tornada somente leitura.

Um preload experimental, `scripts/rollback-timer-guard-diagnostic.cjs`, substitui funções JavaScript de timers e processos filhos antes do programa sintético e sincroniza os exports ESM nativos. O canário tentou `setInterval`, `setTimeout` e `setImmediate` globais, `setInterval` e `setTimeout` de `node:timers`, `setTimeout` de `node:timers/promises` e `child_process.spawn`. Uma referência interna ao `setTimeout` original é usada exclusivamente para encerrar o próprio canário e comprovar que nenhum dos callbacks bloqueados foi executado.

## Resultado reproduzido

Comando: `node scripts/rollback-full-instrumentation-canary.mjs`.

```json
{"denied":7,"callbacks":0,"writeDenied":true,"blocked":7,"releaseStarted":false,"instrumented":true,"gate":"NOT_READY"}
```

As sete chamadas selecionadas foram interceptadas e o `UPDATE` SQLite equivalente à inicialização antiga falhou por banco somente leitura. `npx biome lint scripts/rollback-full-instrumentation-canary.mjs scripts/rollback-timer-guard-diagnostic.cjs` passou, com dois arquivos verificados.

## Limites decisivos

- A proteção substitui funções no runtime e tem uma referência interna ao timer original exposta ao programa sintético; **não é barreira de segurança nem garante que uma aplicação não possa contorná-la**. Não testa `process.nextTick`, microtasks, outros caminhos nativos, módulos que tenham guardado referências anteriores, workers ou API externa de Node, nem todas as formas de executar subprocessos.
- O isolamento Docker e as sete chamadas testadas não demonstram supressão integral do worker, ausência de todo ingresso mutável ou bloqueio de toda rede. O resultado não substitui os demais canários da ADR-004.
- O `UPDATE` de inicialização não foi suprimido nem convertido em sucesso. Sua falha demonstra que a estratégia com SQLite somente leitura não inicia essa sequência; não demonstra comportamento da aplicação histórica completa.
- Nenhum bundle, imagem histórica ou entry point do Posta foi iniciado por este experimento. Não há prova de compatibilidade, leitura de campanhas, ausência de escrita pela release, nem rollback funcional. Não realizar operação na base operacional com base neste resultado.

## Identidade dos arquivos

| Arquivo | SHA-256 |
| --- | --- |
| `scripts/rollback-full-instrumentation-canary.mjs` | `05fb6efbac3561d0db2edd3789f5ef92c4cc1a119f89a63c6d6bc535d0ac724a` |
| `scripts/rollback-timer-guard-diagnostic.cjs` | `d24b606634c089e51c2b31f9ec9b37710407a05d81fb689ce871bf5684e0777e` |

A Story 1.1 mantém seu critério atual e seu status; o parecer arquitetural e a avaliação de produto são necessários para qualquer alternativa forward-only.
