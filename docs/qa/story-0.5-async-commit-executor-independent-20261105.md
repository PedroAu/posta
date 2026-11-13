# QA independente — executor assíncrono de commits

**Data:** 2026-11-05  
**Resultado:** FAIL parcial da fronteira de callback; não é gate de produção.  
**Escopo:** SQLite em memória, autoridade e guarda sintéticas e Node 22.23.3. Não houve AWS, rede externa, envio ou acesso à base operacional.

## Achado HIGH — trabalho assíncrono continua após rollback

`createAsyncCommitExecutor().run()` aceita uma função `action` fornecida pela composição. Depois de invocá-la dentro de `BEGIN IMMEDIATE`, recusa retornos com `then` e reverte sua transação. Essa recusa não cancela uma continuação assíncrona que a função já tenha agendado e que detenha referência à conexão SQLite.

**Reprodução independente:** inicializei o schema e o journal sintéticos, com âncora consistente e autoridade fake que confirma a reserva. Passei como ação uma função comum equivalente a `() => Promise.resolve().then(() => db.prepare(...).run(...))`, que insere uma linha sintética de conflito. `run` retornou erro `external commit uncertain` e `status().uncertain === true`; após o próximo turno do event loop, o SQLite continha **1 conflito e 0 linhas no journal**. A mutação ocorreu depois do rollback, fora da transação/journal e da confirmação externa.

O teste evidencia a consequência de um callback interno incorreto ou comprometido. O spool atual fornece callbacks internos síncronos; não demonstrei que uma requisição HTTP consiga fornecer `action`, nem acesso operacional. O executor ainda não está ligado ao receptor ou ao worker. Mesmo assim, não é seguro tratar a detecção de Promise como cancelamento ou como prova de que não houve efeitos tardios.

**Recomendação:** manter a composição operacional fechada até que o chamador não possa fornecer funções ou obter a conexão bruta, e que as mutações sejam operações internas fixas com fronteira comprovada. Verificar reentrada e trabalho tardio, fechamento durante cada `await`, e efeitos antes/depois da confirmação externa. Uma simples checagem do retorno, do tipo declarado da função ou da guarda depois do callback não cancela SQL já agendado. Se o estado for incerto, preservá-lo e reconciliá-lo; não alegar rollback global.

## Outros controles examinados

- Os testes existentes cobrem quatro fases do spool, confirmação de nonce antes da intenção, falha de confirmação, clone antigo e adulteração pontual de journal/spool em fixtures.
- Exclusão contínua durante `await` e `COMMIT`, identidade do serviço externo, restore da própria autoridade, acesso por outra conexão e cancelamento remoto não foram comprovados. O resultado permanece `clean: false` e não autoriza ACK.
- Uma tentativa de alterar SQL do catálogo com NUL foi recusada antes de reservar externamente após a atualização concorrente do validador de schema; esta observação é limitada aos bytes abaixo e não substitui a revisão própria do schema.

## Testes e hashes

`npx --offline --yes node@22.23.3 --test tests/intake-async-commit-executor.test.mjs tests/intake-spool-async.test.mjs tests/intake-spool-checkpoint.test.mjs`: **20/20, exit 0**, sem skips. O cenário adversarial acima foi executado separadamente com fixture SQLite em memória.

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/async-commit-executor.mjs` | `8fe92a89e7cd05ae47d41628ba3e2d7a083dcafebfa8fe13d5e3edcdd380605b` |
| `server/intake/spool-store.mjs` | `ea533834b7ee1edb724c71ab80c806d3c5319c226200f08997952de05e78f529` |
| `server/intake/spool-checkpoint.mjs` | `3bd43ee3c3819ce0650d662f18bb47c1c949494c855aee44f1a631442bad284e` |
| `server/intake/spool-schema.mjs` | `da6206c5c5e0c69bffe24a610babe6030e68e4a3d45d0af46dfc62b7bb4b2563` |
| `tests/intake-async-commit-executor.test.mjs` | `44f87226d9d0d9b162ee3f89418ae88822b5a7c91a3c22644126feb400a512a6` |

Nenhum código de execução ou dado operacional foi alterado nesta revisão.
