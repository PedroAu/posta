# Story 1.1 — Rechecagem independente da saída fechada

**Data:** 2026-11-05  
**Resultado:** PASS parcial para os cenários examinados; NO-GO operacional permanece.  
**Escopo:** SQLite em memória e bancos temporários, sem AWS ou dados operacionais.

## Resultado

O módulo de runtime agora recusa `resume` incondicionalmente, antes de ler argumentos ou executar callbacks. Em ensaio independente com getter que lançaria erro, o getter e o relógio não foram invocados. O caso anterior de wrapper que retorna Promise permanece reproduzível apenas no kernel movido para `tests/helpers`; o teste usa seu commit anterior para conferir que a inspeção não o trata como rollback nem autorização.

`inspectOutcome` utiliza transação de leitura, valida sessão/usuário/tenant e não grava linhas nas operações examinadas. Uma fixture com dois tenants recusou sessão do tenant estrangeiro; a auditoria correspondente retornou `audit_observed` e digest divergente retornou `outcome_unknown`. Em ambos, `readyToResume` permaneceu `false`; `total_changes()` não mudou e nenhuma transação permaneceu aberta. O resultado observado não prova origem/autenticidade da auditoria, estado físico do banco, ausência de escritor tardio, cobertura ou posse da guarda.

`node --test tests/maintenance-exit-core.test.mjs tests/maintenance-exit-closed.test.mjs` passou **9/9**, exit 0. Os seis testes do primeiro arquivo usam o **kernel inseguro em fixture**, enquanto os três do segundo exercitam a API de runtime fechada e a reabertura do banco. A fixture não concede autorização operacional.

| Arquivo | SHA-256 |
| --- | --- |
| `server/maintenance-exit-core.mjs` | `679028b554342d1ad4cb93bc4d56a446ceab67d46dc9a6cfcd324cf44688b70f` |
| `tests/maintenance-exit-closed.test.mjs` | `d250fd0edeb60266096782e527aaa587e5e49a07546dce8218362e356ed17615` |
| `tests/helpers/maintenance-exit-kernel-fixture.mjs` | `dc9011b5308909491b64f08124bf49e036a92b3b96d22f542d91e7adc7cb2cd8` |

Não houve alteração de runtime, acesso operacional ou rede externa. A saída real continua não implementada: exige autoridade, fencing e reconciliação durável de resultados incertos comprovados no ambiente selecionado.
