# Story 0.5 — QA independente do spool assíncrono

- **Data:** 2026-11-05
- **Resultado:** FAIL parcial; não constitui gate de produção.
- **Escopo:** SQLite em memória, chave/lock/executor sintéticos e dados fictícios. Nenhuma rede ou dado operacional.

## HIGH — Incerteza concorrente não interrompe a gravação em andamento

`persistAsync` verifica `poisoned` apenas na entrada. Em quatro ensaios independentes, pausei o executor após o commit local das fases `binding`, `binding-check`, `nonce` e `intent`, chamei `store.markUncertain()` e liberei a confirmação. Em todas, a Promise retornou `persisted` e havia uma intenção no banco. Portanto, uma marcação de incerteza durante um `await` não é observada pelo trabalho em andamento. Isso é particularmente relevante porque `markUncertain` é usado para impedir novas gravações após falha de quarentena; a instância não deve informar êxito depois que essa condição foi sinalizada.

Na fase `intent`, o commit já havia ocorrido antes da marcação: o resultado correto deve preservar o registro e reportar incerteza, sem alegar rollback. Nas fases anteriores, a implementação deve impedir novas mutações e cifra após detectar a marca, respeitando reservas de nonce já confirmadas. A ocorrência no fluxo normal entre processos não foi demonstrada; o caso usa dependências sintéticas da composição interna, sem endpoint ou ACK HTTP integrado.

Recomenda-se revalidar o estado de incerteza após cada `await` e antes de cada transação, cifra e retorno, sob as garantias reais da composição. Cobrir todas as fases, duplicata e conflito, fechamento/lock perdido, commits incertos e reabertura. Um booleano em memória continua insuficiente para bloquear outras instâncias ou sobreviver a reinício.

## Verificações e limites

`node --test tests/intake-spool-async.test.mjs`: **6/6, exit 0**. A suíte não cobria a marcação concorrente. Os ensaios não comprovam autoridade externa, fencing, persistência física, cancelamento de operações já iniciadas ou recebimento durável.

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/spool-store.mjs` | `e14911c260289c2efdacb5ae23f3893415fde13fb2e8c6d951b7e58b04e24002` |
| `server/intake/envelope.mjs` | `11f1970109585530f47443a7ba11ae5e178bd0fae3fe59d9201f99d42a7402c3` |
| `tests/intake-spool-async.test.mjs` | `cbd683e774ab69e46b9b575132327288e39ece027f5c18d48a77a42e693cd236` |

Nenhum arquivo de runtime foi alterado e nenhum dado operacional foi acessado.
