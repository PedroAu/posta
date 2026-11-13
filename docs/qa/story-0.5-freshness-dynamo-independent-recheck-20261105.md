# Rechecagem independente — exaustão u64 na autoridade candidata

**Data:** 05/11/2026  
**Resultado:** PASS parcial da fronteira u64 relatada em [parecer anterior](story-0.5-freshness-dynamo-independent-20261105.md). Não é gate da Story 0.5 nem liberação operacional.

A reserva exige agora espaço para seus dois incrementos e posição posterior; `max−2` permite reserva e confirmação até `max`, enquanto `max−1` e `max` recusam nova reserva antes de qualquer chamada externa. Tombstone aceita `max−1` e recusa `max`; observação de estado preexistente `PREPARED` na fronteira continua disponível e devolve `clean:false`. Uma fotografia ausente ou incompatível permanece `UNCERTAIN`, também com `clean:false`.

`node --test tests/intake-freshness-dynamo-protocol.test.mjs` passou **9/9**, exit 0. Matriz independente com 18 asserções para `max−2`, `max−1` e `max`, reserva, confirmação, tombstone, snapshot e ausência de itens passou. Os testes operam apenas nos construtores e em interpretador sintético; nenhum recurso AWS foi consultado ou criado.

Isto não prova a aceitação real das expressões pela AWS, durabilidade ou consistência do serviço na conta, protocolo completo de falhas/retry, identidade do recurso, IAM, isolamento ou fencing. As fontes oficiais e limites de compatibilidade estão no parecer anterior. Não existe cliente AWS operacional, composição com spool ou autorização de ACK nesta fatia.

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/freshness-dynamo-protocol.mjs` | `92e3398e9dbb07e48f7ef8136a65044012fb520984e41e2efa79fe78b0e08a13` |
| `tests/intake-freshness-dynamo-protocol.test.mjs` | `aedd847c3c169fdc02ceeee92fb3abffead1df13e71d809f965bb5c5a8f67e88` |
