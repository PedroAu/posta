# Story 1.1 — Revisão independente do fluxo de envio V2

**Data:** 2026-11-05  
**Resultado:** FAIL parcial — resultado confirmado fora da exclusão simulada.  
**Escopo:** módulos locais não integrados, SQLite e dados sintéticos em diretório temporário, sem provedor real, credenciais ou acesso operacional.

## Achado HIGH — retorno antecipado da guarda e ordem de microtarefas

Em `createV2SendFlow`, `active` só se torna falso no `finally` depois de `await withSendFence(...)`. Quando uma guarda defeituosa chama o callback e retorna imediatamente sem aguardar sua Promise, a exclusão pode terminar antes da continuação de `inside()`. Se o adaptador retornar uma Promise já resolvida, a continuação pode executar antes de o `await` externo retomar. A verificação de `active` ainda passa e `finish('accepted')` pode ser confirmado sem a guarda.

Reproduzi com `createMaintenanceV2` real, migrations e `queueFixture` em banco temporário: a guarda fake marcou `held=true`, iniciou o callback sem retorná-lo e marcou `held=false`; o adaptador fake devolveu imediatamente um identificador. O fluxo retornou `{status:'accepted'}`, a tentativa e o job ficaram `accepted`, e uma observação da chamada a `finish` confirmou `held=false`. Nenhum email foi enviado. Se o adaptador mantém uma Promise pendente até a guarda retornar, o teste existente mantém `prepared`, mas isso não cobre a ordem de microtarefas reproduzida.

A reprodução modela uma guarda que viola o contrato de aguardar a conclusão; não demonstra que um fence operacional exista ou se comporte assim. Ainda assim, o módulo afirma detectar esse comportamento, e o resultado de sucesso não comprova posse da exclusão. Antes de integrar, o contrato precisa garantir que o commit do resultado ocorra sob exclusão verificável até sua conclusão; verificar somente `active` após `await` não comprova posse do lock. A correção deve testar Promise imediatamente resolvida, rejeitada e pendente, guarda que retorna, rejeita ou retém callback e retomada tardia. Uma verificação de estado declarada pelo próprio callback continua insuficiente para provar fencing no host.

## Outras verificações e limites

- `node --test tests/maintenance-v2.test.mjs`: **26/26**, exit 0; inclui suspensão, mudança de consentimento, reentrada parcial, HTTP local, abortos e crash sintético. O novo caso acima não estava coberto.
- Três verificações adicionais com colaboradores fake passaram: entrada duplicada da guarda recusada, callback pendente após exceção sem gravação posterior e erro ao registrar `not_started` tratado como reconciliação. Isso verifica apenas a sequência simulada.
- Uma primeira variante do experimento com `send` contendo uma espera adicional terminou com erro `Guarda de envio indisponível`; a variante com Promise imediatamente resolvida reproduziu aceitação fora do lock tanto com dublês mínimos quanto com SQLite de fixture e módulo V2 real.
- O fluxo permanece desconectado do aplicativo, sem fence operacional, autoridade de identidade ou prova de isolamento. Este parecer não demonstra exploração por HTTP, entrega nem durabilidade física e não aprova integração ou saída de manutenção.

## SHA-256 dos arquivos revisados

| Arquivo | SHA-256 |
| --- | --- |
| `server/send-v2-flow.mjs` | `214130f19f03583f5df9402cc031bd458fb76033445b717a25fb856511072f78` |
| `server/maintenance-v2.mjs` | `0b837ebb33eebafa71016c1a0ad4dfb6eb7b16ab327dbf1df579721bfce4ed01` |
| `tests/maintenance-v2.test.mjs` | `0bf26f7dae7952964b305cf977c74b2bddc94be8226607d7b5e4227cb51e902b` |
