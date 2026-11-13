# Story 0.5 — Rechecagem independente do spool assíncrono

- **Data:** 2026-11-05
- **Resultado:** PASS parcial para o achado de incerteza concorrente do [parecer anterior](story-0.5-spool-async-independent-20261105.md); não é gate de operação.
- **Escopo:** Node 22.23.3, SQLite em memória e arquivos temporários, chaves, locks e executor sintéticos. Nenhuma rede ou dado operacional.

## Verificação

Repeti independentemente a sinalização de `markUncertain()` após o commit local e antes da confirmação nas fases `binding`, `binding-check`, `nonce` e `intent`. Nas quatro, `persistAsync` rejeitou com `spool requires reconciliation`; nenhum resultado `persisted` foi devolvido. Nas três primeiras não havia intenção; após `intent`, a intenção já confirmada localmente foi preservada, sem afirmar rollback.

Após uma persistência válida, repeti a sinalização durante a leitura de duplicata e durante o commit do conflito: ambos rejeitaram sem resultado normal. Os testes do desenvolvedor verificam que a quarentena de conflito já confirmada é preservada. Callback retido após retorno, liberação prematura do lock e falha de confirmação de nonce também são cobertos pelos testes dirigidos.

`npx --offline --yes node@22.23.3 --test tests/intake-spool-async.test.mjs`: **9/9, exit 0**. SQLite no Node 22 exibe aviso de recurso experimental.

## Limites

O sinal de incerteza é local à instância e não demonstra persistência após reinício, bloqueio de outras conexões ou processos, autoridade externa, fencing físico, cancelamento remoto ou segurança da janela durante `COMMIT`. Uma intenção já confirmada permanece sujeita a reconciliação. Os ensaios não comprovam ACK HTTP ou operação no servidor.

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/spool-store.mjs` | `ea533834b7ee1edb724c71ab80c806d3c5319c226200f08997952de05e78f529` |
| `server/intake/envelope.mjs` | `11f1970109585530f47443a7ba11ae5e178bd0fae3fe59d9201f99d42a7402c3` |
| `tests/intake-spool-async.test.mjs` | `18b19abf0e3ec7fbf0b12bcd0f615e06a9e0e5012594af64759849708f5626c6` |

Nenhum arquivo de runtime foi alterado e nenhum dado operacional foi acessado.
