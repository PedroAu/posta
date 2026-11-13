# Story 0.5 — Revisão independente do diagnóstico de recuperação

**Data:** 2026-11-04  
**Resultado:** CONCERNS / sem gate operacional. Escopo: SQLite em memória, locks e autoridades sintéticos, sem rede ou base real.

## Resultado e limites

O comando `node --test tests/intake-recovery-barrier.test.mjs tests/intake-spool-store.test.mjs tests/intake-envelope.test.mjs tests/intake-replay.test.mjs` terminou com **57/57**, exit 0. Nos casos cobertos, a inspeção detecta envelope adulterado, chave indisponível e revogação simulada; a transação é encerrada e o estado permanece `clean:false`.

Em reprodução independente com uma intenção sintética, a inspeção informou `verified:true` e `pending:1`. Após alterar diretamente `state` para `applied` e substituir `delivery` e `digest`, retornou `verified:true` e `pending:0`. Após excluir diretamente a linha, voltou a retornar `verified:true` e `pending:0`. O teste demonstra que o diagnóstico autentica os envelopes **ainda presentes**, mas não comprova integridade ou completude do ledger, estado, identidade de deduplicação, contagens, cobertura ou existência de linhas removidas. Não demonstra que um ator externo tenha acesso ao banco ou que o fluxo normal execute essas alterações. `clean` continuou sempre falso.

O nome `verified` pode ser confundido com uma validação global. Recomenda-se restringir semanticamente o sinal a autenticação dos envelopes presentes no snapshot, tornar explícitas as contagens como não autenticadas e manter qualquer gate bloqueado até reconciliação com marcadores principais, checkpoint e autoridade independentes, conforme ADR-012. A simples mudança de nome não supre essas garantias.

## Limite de callbacks assíncronos

Em fixture independente, uma operação `async` fornecida a `withAttempt` aguardou uma microtask e depois alterou uma variável. A chamada retornou `recovery attempt blocked` porque o retorno era Promise, mas a continuação assíncrona ainda executou após o bloqueio. O contrato aceita somente callbacks síncronos e a composição é confiável e experimental; rejeitar uma Promise após chamar o callback não cancela suas ações futuras. Isso não representa uma vulnerabilidade HTTP demonstrada. É necessário impedir por desenho que callbacks assíncronos possam alcançar efeitos reais, ou adotar um protocolo assíncrono que mantenha o lock até a conclusão e teste essa fronteira; o código atual não constitui essa prova.

O snapshot `BEGIN IMMEDIATE` e as verificações de fence são mecanismos de diagnóstico local. Não provam fencing irrevogável no commit, exclusão de não cooperantes, proteção de inode, continuidade após restore, autoridade externa ou cobertura de eventos não recebidos.

## Hashes revisados

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/recovery-barrier.mjs` | `4b65617538867e6ced0493c6e0271c705214ff08e966357f419e6749c4a0355b` |
| `server/intake/spool-store.mjs` | `7ceb74c783a7ba80179b35e15f5149e7f81f181fddb337ec7ca52bd56c78d98d` |
| `tests/intake-recovery-barrier.test.mjs` | `19e231e28478924e95988d96e492cecadfe6a3fbf3ea6411a244815157af23ed` |

Nenhum código operacional, dado real, configuração, provedor ou gate de envio foi alterado nesta revisão.
