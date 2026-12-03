# Estabilidade de duas fixtures do gate Node — 03/12/2026

Base local `c756a07`, branch `codex/posta-test-stability-20261203`. Ajuste somente em testes, vinculado às Stories [1.1](../stories/1.1.story.md) e [1.2](../stories/1.2.story.md). Nenhum código produtivo, recurso AWS, banco operacional ou envio foi alterado.

## Falhas observadas no gate integral anterior

O gate sequencial da integração anterior (`/tmp/posta-final-npm-full-sequential.log`) terminou 2.263 testes/2.167 PASS/2 falhas/94 skips. O teste de quota em `operational-main-coordinator-context.test.mjs` falhou antes do preflight com `supervisor operation scope unavailable`; o teste mTLS de `closeAndWait` esperava uma requisição recebida, mas observou zero. Esses dois arquivos eram byte-idênticos ao main `7407304` antes do patch. A execução integral anterior permanece falha, mesmo com os focados posteriores aprovados.

## Causas e correções

1. A fixture de supervisor construía um relógio com `maxErrorNs: "0"`, mas chamava `Date.now()` separadamente para `realtimeNs`, `lowerNs` e `upperNs`. Se o milissegundo mudasse entre chamadas, o intervalo de erro zero ficava inconsistente e o scope fechava antes de avaliar a quota. Agora um único `realtimeNs` alimenta os três campos. O validador produtivo não foi afrouxado.
2. O teste mTLS aguardava 10 ms antes de chamar `closeAndWait`. Sob carga, o handshake ainda podia estar em curso e o servidor não havia aceitado a requisição. A fixture agora sinaliza a admissão real e retém a resposta até o transporte fechar; o caso aguarda esse sinal ou falha pelo prazo da própria troca. O prazo de transporte apenas desse caso passou de 500 ms para 2 s para não confundir handshake lento com drenagem. A resposta é liberada no cleanup mesmo após erro; o runtime produtivo não mudou.

## Verificação local

- Node `v26.14.0`; os dois arquivos focados passaram **48/48**, zero falhas, no patch final (`/tmp/posta-test-stability-final-focused.log`). A requisição mTLS ativa fechou em 229 ms nesse ensaio, sem deadlock.
- Antes do último ajuste de prazo, três repetições só dos dois casos afetados passaram **2/2** cada (`/tmp/posta-test-stability-repeat.log`). Essas repetições não substituem o teste final dos dois arquivos.
- `npm run lint`, `npm run typecheck`, `npm run build` e `git diff --check` passaram. Lint registrou seis informações já existentes. Logs `/tmp/posta-test-stability-{lint,typecheck,build}.log`.
- SHA-256 dos arquivos de teste: scheduler `e9552c4d5963ae9190cb70a22a6491948a28500f9434c65eacd45b51606e8ad8`; mTLS `e9ae34900f917368d1d18964a7b72e5576f0ca535d68d03094250ab6567db9a7`.

O gate `npm test` integral do patch final e o QA independente ainda estão pendentes. Estas fixtures locais não comprovam scheduler, autoridade, transporte ou envio em produção; Stories 1.1 e 1.2 preservam os gates operacionais fechados.
