# Rechecagem independente — guarda global do spool assíncrono

**Data:** 2026-11-05  
**Resultado:** CONCERNS / NO-GO operacional. O cenário anterior de perda observada da guarda agora recebe verificações adicionais, mas a guarda global ainda não é obrigatória para todo acesso ao spool.

## Persistência direta sem guarda global

`createPrivateAsyncSpool` devolve um objeto com método público `persist`. A composição do coordenador guarda esse mesmo objeto e encaminha sua própria operação por `persistWithGlobalGuard`; entretanto, uma chamada direta a `spool.persist` não possui `activeGuard`, e o `combinedFence` só verifica a guarda global quando ela existe.

Reproduzi no Node 22.23.3 usando uma cópia temporária da fixture existente, dois arquivos SQLite temporários e autoridade sintética. Configurei `withGlobalLock` para contar chamadas e lançar erro; em seguida, invoquei diretamente `spool.persist` com uma intenção sintética. O resultado foi `persisted`, as quatro fases externas foram confirmadas e o contador de chamadas da guarda global permaneceu zero. Nenhum ACK HTTP é concedido: o resultado mantém `clean:false` e `httpAcknowledgementPermitted:false`.

A reprodução exige acesso interno à referência do spool. Não demonstra endpoint HTTP, escrita por ator externo nem que o fence da instância tenha falhado. Porém, o coordenador recebe esse objeto do chamador e a própria API o expõe, logo a associação por `WeakMap` não torna obrigatória a passagem pela guarda global. Antes de integrar, a composição precisa manter o handle privado e exigir capability válida para toda persistência; um método direto que aceite escrita sem ela não pode ser tratado como fronteira operacional. Isso continua sem comprovar isolamento contra código privilegiado, troca de arquivo ou revogação durante `COMMIT`.

## Perda de guarda e testes

Os testes novos exercitam liberação precoce e perda após commit de nonce: eles mantêm o resultado sem ACK, marcam incerteza e impedem a fase posterior nos cenários testados. Um efeito já confirmado é preservado; a rejeição não constitui prova de rollback. Não se demonstra aqui que uma guarda real não possa ser revogada dentro do commit nem que um resultado remoto incerto tenha sido cancelado.

`npx --offline --yes node@22.23.3 --test tests/intake-async-coordinator.test.mjs tests/intake-spool-async.test.mjs tests/intake-async-commit-executor.test.mjs`: **28/28, exit 0, sem skips**. O teste independente adicional passou na reprodução descrita e utilizou somente dados sintéticos; seu arquivo temporário foi removido após execução. Não houve rede externa, AWS, envio ou acesso a dados operacionais.

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/async-coordinator-core.mjs` | `b7933aacf969ab904b2126afa116e8e658efef1ca17fea24ba0d6c5b6cac2e1f` |
| `server/intake/private-async-spool.mjs` | `d6d87550007c0a77c2b502e1d180242347304493feb66ee231023cf89b4121f0` |
| `tests/intake-async-coordinator.test.mjs` | `5c7633427a90146813785164cd139983e0eb89d776db361dbce26bf8a4f79f12` |
