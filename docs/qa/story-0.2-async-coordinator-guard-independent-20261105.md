# QA independente — rechecagem da guarda do spool assíncrono

Data: 2026-11-05. Parecer: **correção do bypass direto aprovada no escopo local; não aprova produção nem encerra a Story 1.1**. Este parecer substitui apenas o achado de persistência direta descrito em `story-0.2-async-coordinator-independent-recheck-20261105.md`.

## Evidência

- A persistência exposta pelo spool rejeita chamadas diretamente; a função que conecta guarda e persistência, e o mapa das capacidades de operação, são privados ao módulo. A capacidade é criada dentro do callback do lock, removida em `finally`, e a guarda também verifica a vigência do lock e do coordenador.
- Suíte Node 22.23.3, com SQLite e autoridades simuladas: 29/29 passaram em `intake-async-coordinator`, `intake-spool-async` e `intake-async-commit-executor`. Inclui tentativa direta antes, durante e depois de operação legítima; callback retido/liberação antecipada; fechamento durante confirmação; confirmação incerta; efeitos já iniciados; receptor HTTP sem 2xx. O teste durante a operação legítima verifica que a tentativa direta não acrescenta entradas à autoridade simulada.
- Regressão independente temporária, sobre a mesma fixture SQLite: 11/11 passaram; confirma superfície de exports, rejeição de capacidade forjada e persistência direta antes e após fechamento, lock indisponível chamado uma vez e zero registros na autoridade simulada. Arquivo temporário removido.
- Efeitos iniciados não são desfeitos magicamente: o teste específico observa efeito local já confirmado e bloqueio da fase seguinte após perda do lock. Nenhum resultado de persistência concede autorização de ACK HTTP.

## Limites

As fábricas e seus provedores são composição interna confiável: um bootstrap que forneça um lock fictício com `assertHeld` sempre verdadeiro não prova exclusão mútua. Estes testes não comprovam identidade de host, lock e fencing reais, durabilidade da autoridade fora do processo, integração de produção, recuperação de dados reais, ACK ao provedor ou entrega. O módulo permanece deliberadamente desabilitado em `NODE_ENV=production`. Não houve acesso à nuvem nem uso de dados operacionais.

## SHA-256 dos arquivos revisados

```text
95acd33ddb52f523a0e4e85b88250f19be2deed3cb52492e1ffbb5278235a64b  server/intake/private-async-spool.mjs
ad2661d03832c4e7f0e3b8ab86aa82f3374cb5f476d197bc09499a8a516adceb  server/intake/async-coordinator-core.mjs
9d0dd3aecea798b5d39f62852a7be6e451ac49afde81e336d6d01ea0c065f545  tests/intake-async-coordinator.test.mjs
38f4506ce9345cfe3522a7866acffe9a7a68378fd12e88289a2455428ba54021  tests/intake-spool-async.test.mjs
8d52b4fee32094bad90a247fa5be870806ed644dc8f8bab082850eecf48d85d3  tests/intake-async-commit-executor.test.mjs
```
