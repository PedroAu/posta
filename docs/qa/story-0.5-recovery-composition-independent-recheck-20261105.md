# Story 0.5 — Rechecagem independente da composição de recuperação

- **Data:** 2026-11-05
- **Resultado:** PASS parcial para perda detectada antes do limite de commit; **CONCERNS** para abertura/schema e janela durante o commit. Não é gate de produção.
- **Escopo:** SQLite temporário ou em memória, dados e fence sintéticos; sem rede externa, dados operacionais ou envio.

## Rechecagem das transações

O novo runner privado da composição recebe o `assertFence` da tentativa, recusa reentrada e verifica antes de `BEGIN`, imediatamente antes de `COMMIT` e depois de commit. Os caminhos de nonce, bindings, dedup, conflito, intenção, quarentena e efeito/marcador passam pelo runner quando executados por essa composição. Os testes dirigidos exercitam perda por trigger durante a mutação, antes do commit, e rollback de efeitos; no commit já confirmado, preservam incerteza em vez de alegar rollback.

O comando `node --test tests/intake-recovery-coordinator.test.mjs tests/intake-sns-replay.test.mjs tests/intake-replay.test.mjs tests/intake-recovery-barrier.test.mjs tests/intake-spool-store.test.mjs tests/intake-envelope.test.mjs` passou **77/77**, exit 0 e sem skips.

Em reprodução independente, uma trigger de fixture invalidou o fence após inserir o marcador principal, antes de a execução retornar ao runner. A operação foi recusada e tanto a supressão quanto o marcador tiveram contagem zero. Em outro ensaio, o fence foi invalidado **dentro da chamada `db.exec('COMMIT')`, após a última verificação e antes do commit SQLite efetivo**: a operação foi recusada posteriormente, mas uma supressão e um marcador já estavam confirmados, enquanto o spool permaneceu `pending`. Ambos os ensaios foram executados em cópia temporária do teste; o arquivo temporário foi removido.

Esta segunda reprodução repete a fronteira original e mostra que as verificações pontuais **não fecham a janela entre a última consulta e o commit**. Isso não contradiz o limite explicitado no código: a propriedade depende de exclusão irrevogável ou fencing do armazenamento durante todo o commit. Uma rejeição após commit não constitui rollback nem autorização de retry cego.

## Achado — DDL de abertura fora do runner

`createRecoveryCoordinator` constrói o spool dentro de uma tentativa, porém `createSpoolStore` e `createNonceAllocator` ainda executam `CREATE TABLE/INDEX IF NOT EXISTS` por `db.exec`, fora do runner transacional. Em ensaio independente `:memory:`, invalidei o fence ao entrar na primeira chamada de DDL; a abertura terminou com erro, mas cinco tabelas do spool permaneceram criadas. Não houve dados reais ou ACK.

O limite já está sinalizado no comentário da composição, porém precisa ser resolvido antes de promovê-la a runtime: versionar/validar o catálogo em bootstrap confiável e cercar os commits necessários sob autoridade e exclusão comprovadas. Também é necessário resguardar a abertura pessimista da barreira e demonstrar continuidade de nonce/chave. `inspectPresentEnvelopes` é somente diagnóstico de leitura e não prova completude ou cutover.

## Limites de interpretação

O resultado positivo é restrito às perdas **observadas antes da última verificação** nas fixtures. Não demonstra fencing real, exclusão de acessos diretos, durabilidade física, ACK, checkpoint externo ou prontidão operacional. A composição retorna `clean:false` e `httpAcknowledgementPermitted:false` e não foi conectada a receptor ou worker operacional.

## SHA-256

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/recovery-coordinator.mjs` | `212b227fc85bca698b41a5546e90ea232b0390bf28b418dff37f894f652acf15` |
| `server/intake/sns-replay.mjs` | `dd85b3e135c68e6b2fadfb8d34dfae50e08598d81dffcedb27275d8d505d8c0c` |
| `server/intake/replay.mjs` | `764c9069ac392e0e7fa7528fba1f3786bb364895ff788645cbf933e6f14a7987` |
| `server/intake/transaction-runner.mjs` | `4e17942323da5c60ed66686314749da8e68b98fd72685e438c59042a5956cc33` |
| `server/intake/spool-store.mjs` | `be761b7c90f5ae5bb04b678492a1ce1a1d842d9add363d6a1c1bb8a1b04bd7aa` |
| `server/intake/envelope.mjs` | `66d255cf64f1eb4d364ddda03e248a2bc6a92ff8cdac0b22123834c478f39274` |
| `tests/intake-recovery-coordinator.test.mjs` | `28302f230f2706d12f6ec53ec67e0ad372806ccd831a510ae69b4c5d66df2f87` |

Nenhum código de runtime, dado operacional, configuração, infraestrutura ou estado de envio foi alterado.
