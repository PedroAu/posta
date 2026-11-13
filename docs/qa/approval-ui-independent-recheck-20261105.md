# QA independente — rechecagem da revisão no painel

**Data:** 2026-11-05  
**Resultado:** PASS parcial da corrida original; CONCERNS de apresentação da expiração.  
**Escopo:** Chromium headless, backend real em loopback, SQLite `:memory:`, gates de envio falsos e dados fictícios. Nenhum envio ou acesso operacional.

## Corrida de edição

`node tests/approval-ui.e2e.mjs` terminou com exit 0. O ensaio reteve separadamente a resposta real do POST e tentou alterar finalidade, início, fim e offset em cada execução; os campos foram desabilitados e um evento de alteração artificial antes da resposta impediu a revisão antiga de aparecer ou ser aprovada. Uma consulta atrasada da campanha anterior também não apareceu após trocar de campanha. O E2E exercitou aprovação e invalidação, Axe na área do painel e viewport de 390 px, com zero jobs.

## Ressalva — estado de janela não atualiza enquanto painel permanece aberto

Num ensaio independente com backend real, controlei `Date.now` do processo do servidor. Criei revisão com janela ativa e, depois da resposta, avancei o relógio do backend em dois minutos para fora da janela, sem consultar novamente. A interface continuou mostrando `Revisão aguardando aprovação.` e o botão `Aprovar revisão` permaneceu habilitado. Após clicar, a consulta atualizada detectou expiração, exibiu o alerta e o estado expirado, e o banco permaneceu com **zero aprovações**.

Isto demonstra estado visual desatualizado até nova consulta; **não demonstra aprovação expirada nem envio indevido**. O botão de envio real e o backend possuem nova verificação, mas não foram exercitados com provedor real. Recomenda-se atualizar ou reconsultar o estado em transições relevantes da janela, informando indisponibilidade da consulta sem inferir validade; testar início, fim, relógio alterado e painel aberto. A autoridade do horário continua no backend.

O script temporário do ensaio foi removido. Os resultados não comprovam tenant isolation exaustivo, deploy, entrega, estado do servidor ou conclusão da Story 1.5. Após alteração, refazer verificações nos novos bytes.

## SHA-256 inspecionados

| Arquivo | SHA-256 |
| --- | --- |
| `src/ApprovalPanel.tsx` | `26a924f59f556c2f241804ad641cd2b10f4012837cf985b1b0b5e8e1de599fe4` |
| `src/Composer.tsx` | `19dfaf6f00b86f965d6b90ad2676981a2b3cd48bef5a0b561db5d0074970220c` |
| `tests/approval-ui.e2e.mjs` | `2c960b6c0d984213baf9ac04a594d95a1dd69126401a716d16f1495483c4b4c6` |
