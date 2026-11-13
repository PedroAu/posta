# Story 1.1 — Revisão independente da seção opaca de envio V2

**Data:** 2026-11-05  
**Resultado:** FAIL parcial — uma tentativa iniciada pode ser associada novamente após perda da seção original.  
**Escopo:** módulo V2 local não integrado, SQLite e dados sintéticos em diretório temporário, verifier e capabilities fakes; sem provedor, rede externa ou dados operacionais.

## Achado HIGH — reatribuição a outra geração após início

`bindSendAttempt` recusa a associação enquanto a seção anterior está ativa, mas aceita uma nova seção quando a anterior foi fechada. Em fixture com migrations reais e módulo `createMaintenanceV2`, associei uma tentativa a uma seção na geração `g1`, executei `markStarted`, fechei a seção e abri outra na geração `g2`. A mesma tentativa foi associada à seção nova e `finish(..., 'accepted', ..., seção g2)` confirmou o estado `accepted`.

Essa sequência não demonstra que o fluxo `createV2SendFlow` normal reatribua a tentativa nem prova exploração por HTTP. Demonstra que a API interna permite perder a vinculação de geração entre início e resolução, de modo que uma futura composição incorreta poderia transformar a perda do fence em resultado confirmado. A tentativa iniciada deve permanecer vinculada irrevogavelmente à seção/geração de início; após perda ou fechamento, qualquer resolução exige protocolo auditado de reconciliação, sem rebind automático. Testar mesma geração, geração distinta, concorrência/reentrada, aceite e falha.

## Ausência de seção antes de iniciar

No mesmo tipo de fixture, `claimWorker`, `markStarted` e `deliveryJob` puderam ser chamados sem abrir ou associar qualquer seção, inclusive quando `verifySendFence` não foi configurado. `finish` sem seção foi corretamente recusado e a tentativa permaneceu `prepared`. O módulo não chama provedor por conta própria e não está integrado; entretanto, essa interface entrega o job ao chamador sem prova de guarda. Uma composição operacional que expuser ou utilizar diretamente esses métodos poderia iniciar a chamada externa fora do fence. A implementação deve tornar a seção obrigatória também nas fronteiras relevantes de claim/início/leitura, ou demonstrar por composição fechada que nenhum outro caminho possa acioná-las. Verificação de capacidade fake não constitui fencing.

## Verificações e limites

- `node --test tests/maintenance-v2.test.mjs`: **34/34**, exit 0. A suíte verifica seção ausente/falsificada/fechada para `finish`, mas não os dois caminhos descritos acima.
- A fábrica captura o verifier; sua credibilidade, o isolamento físico e a manutenção do lock durante o commit ou início efetivo do SES não são demonstrados por esta revisão.
- Não houve mutação de runtime, chamadas de envio, acesso AWS ou alteração de banco real. As fixtures foram removidas após os ensaios.

## SHA-256

| Arquivo | SHA-256 |
| --- | --- |
| `server/send-v2-flow.mjs` | `1b5412f3cd8082e5f920d22964ca90411ab224f67712cc619cb7d998eeb80bc5` |
| `server/maintenance-v2.mjs` | `7a6bc0c131b1490f4f3f1516b6c6f352dd0e5986ec9064f16abebcfe6034f704` |
| `tests/maintenance-v2.test.mjs` | `3e05636c6ad91e3363363e51ea6ba31fde0a0b22e39983a00bb5801086fd1985` |
