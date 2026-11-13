# Rechecagem independente — executor assíncrono

**Data:** 2026-11-05  
**Resultado:** FAIL parcial na fronteira de transação; sem gate operacional.  
**Escopo:** Node 22.23.3, SQLite de fixture e autoridade/guarda sintéticas. Sem AWS, dados operacionais, publicação ou envio.

## Novo achado HIGH — view permite encerrar a transação

`transactionScope` entrega ao callback uma view com `prepare(sql)`. A lista de SQL recusado inclui DDL, `PRAGMA` e outras operações, mas permite `COMMIT`, `END`, `ROLLBACK` e `SAVEPOINT`.

**Reprodução independente:** com journal inicial válido e guarda fake, a ação chamou `view.prepare('INSERT INTO intake_spool_conflicts VALUES(?,?)').run(...)` e depois `view.prepare('COMMIT').run()`. O executor detectou a transação encerrada, lançou `external commit uncertain` e ficou `uncertain:true`; entretanto, a linha de conflito já estava gravada e o journal continuou vazio. Substituir `COMMIT` por `END` produziu o mesmo resultado. Com `ROLLBACK` ou `PRAGMA user_version=9`, o ensaio não deixou a linha; `SAVEPOINT x` foi permitido e o executor concluiu com uma linha de conflito e uma no journal.

O callback é uma fronteira **interna e confiável**; não demonstrei acesso por HTTP nem efeito operacional. A falha demonstra que a view não garante, por si só, propriedade exclusiva da transação enquanto aceita SQL arbitrário. O lock da guarda, a autoridade real e o acesso direto a uma conexão retida continuam fora da prova.

**Recomendação:** não habilitar a composição operacional com essa view genérica. Preferir operações de domínio fixas e instruções SQL controladas internamente; uma denylist de palavras não é uma fronteira robusta. Testar `COMMIT`, `END`, `ROLLBACK`, `SAVEPOINT`, execução tardia, reentrada e tentativas de alterar o journal ou usar SQL inesperado. Nunca afirmar rollback apenas porque o executor retornou erro: o commit pode ter ocorrido.

## Achado anterior — continuação tardia

A reprodução anterior que usava a view e um statement retido retornou erro depois do rollback e **não** inseriu a linha após a microtarefa: a capacidade revogada bloqueou esse uso. Os testes também exercitam a composição privada e a recusa em produção. Isso não impede trabalho tardio de código que já possua uma conexão bruta; a nova factory depende de posse exclusiva dessa conexão e permanece fechada em produção. `clean` e ACK continuam falsos.

## Testes e hashes

`npx --offline --yes node@22.23.3 --test tests/intake-async-commit-executor.test.mjs tests/intake-spool-async.test.mjs tests/intake-spool-checkpoint.test.mjs`: **23/23, exit 0**, sem skips. Os ensaios de `COMMIT`, `END`, `ROLLBACK`, `PRAGMA`, `SAVEPOINT` e statement retido foram adicionais e independentes.

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/async-commit-executor.mjs` | `6ef4b9d1847f7caa29a9b7dd38ad83c58a32b4a049a074abc6acbb3fcf9769e8` |
| `server/intake/private-async-spool.mjs` | `e2b318129a494aef56944dc9e298136460825a0d34477aeb84efd96ecbaa97ee` |
| `server/intake/spool-store.mjs` | `07e0ed57c8676d417f09730a5bf66a49b3f8e35a8129ed17e5323cb12f9ed4a9` |
| `tests/intake-async-commit-executor.test.mjs` | `75abaf6049765fa5c2d574630ace8b06f411734a54e18b308656836beb6a221e` |

Nenhum código de execução ou dado operacional foi alterado nesta revisão.
