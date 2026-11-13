# QA independente — coordenador assíncrono de ingresso

**Data:** 2026-11-05  
**Resultado:** CONCERNS; não é gate de operação ou de recebimento HTTP.

## Guarda perdida durante persistência aguardada

O coordenador verifica `assertHeld` antes e depois de aguardar `spool.persist`, mas não entrega a capability da guarda global ao spool nem consegue cancelar uma persistência já iniciada. Reproduzi com guarda e spool controlados: a guarda chamou o callback e foi liberada antes da Promise do spool terminar; após liberação da Promise, o spool registrou um efeito. O coordenador retornou erro, e `status()` permaneceu com `clean:false` e `httpAcknowledgementPermitted:false`. Resultado observado: `result=rejected`, `writes=1`.

O ensaio comprova que a recusa do resultado não é prova de ausência de efeito após perda da guarda. A dependência de uma guarda correta é declarada no código, e o teste usa um spool fake deliberadamente controlado: não comprova que o spool SQLite real confirma escrita sem sua própria guarda, nem exposição por HTTP. O teste existente de liberação prematura também afirma a recusa e o bloqueio de nova operação, mas não verifica que a persistência em andamento cessou.

Antes de uma composição operacional ou ACK, demonstrar que a mesma autoridade mantém exclusão durante cada commit do spool, que sua perda impede iniciar os commits seguintes e que resultados já confirmados são tratados como incertos, nunca desfeitos por alegação. Uma Promise rejeitada ou `close()` não cancelam automaticamente a operação remota. As limitações de revogação durante `COMMIT`, restore/clone, identidade de arquivos e credenciais ainda exigem prova independente no host; um callback que afirma posse não fornece essa prova.

## Escopo e testes

O código copia os campos assinados do SNS antes da verificação assíncrona e copia a referência do token antes da persistência. O verificador e o índice são dependências de bootstrap confiável; esta revisão não atesta identidade de tenant, histórico de reinscrição ou validade de um índice operacional. A composição não fornece replay e retorna sempre `clean:false` e `httpAcknowledgementPermitted:false`; não se constatou falso ACK no cenário examinado.

`npx --offline --yes node@22.23.3 --test tests/intake-async-coordinator.test.mjs tests/intake-coordinator-core.test.mjs tests/intake-spool-async.test.mjs`: **28/28, exit 0, sem skips**. A reprodução separada foi executada localmente com dados sintéticos; não houve AWS, rede externa, envio ou dados operacionais.

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/async-coordinator-core.mjs` | `624de664208f5eca93dcce0a9d27dc973ebe492fdfec8386e0197c8ef5044be0` |
| `server/intake/private-async-spool.mjs` | `e2b318129a494aef56944dc9e298136460825a0d34477aeb84efd96ecbaa97ee` |
| `server/intake/coordinator-core.mjs` | `8ce6954c1400d18e586fa3c2f2ea11aed282f351132c431ce28f4e553659195e` |
| `tests/intake-async-coordinator.test.mjs` | `b17a616d9dfd3cd0c4a39cb430a824a10426d9447511bdef007f32ea34194b6b` |
