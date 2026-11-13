# Story 1.1 — Ensaio parcial de correção forward

**Data:** 2026-11-03  
**Estado:** evidência parcial em fixture sintética; não comprova recuperação operacional nem conclusão da Story 1.1.

O teste `tests/forward-recovery-drill.test.mjs` cria um banco temporário com a fixture legada, aplica `0001`/`0002` pelo runner e acrescenta uma correção `0003` exclusivamente em memória ao catálogo do teste. Essa correção altera somente a descrição de um job já `failed`, que permanece `failed`; nenhuma mensagem é enviada.

O teste verifica que `up` recusa um gate ligado e um job em `processing`; uma falha após alteração parcial reverte a mudança e preserva o ledger; em seguida, a correção é aplicada com backup prévio. O manifesto `0002` é verificado por SHA-256 e integridade, a cópia é restaurada com a API SQLite, e são comparadas integralmente 15 tabelas e todas as colunas dos jobs. O ledger das versões anteriores é preservado e o banco é reaberto para confirmar a correção e o estado `failed`.

O ensaio integrado agora inclui um segundo cenário com aplicativo real e adaptador sintético: a chamada em voo permanece pendente enquanto manutenção é ativada; o ingresso POST e novo tick são recusados. A chamada é liberada com erro ambíguo, o job permanece `failed`, a manutenção só aparece drenada após término e não ocorre segunda chamada. Após encerrar o aplicativo, o runner aplica a `0003` sintética com gates fechados; o backup com manifesto é restaurado e são comparadas 15 tabelas, jobs completos e ledger. O leitor autenticado consulta a mesma restauração e a base corrigida com o catálogo de teste; uma versão não presente no catálogo é recusada.

O primeiro cenário verifica que, com manutenção ativa mas uma lease em aberto e fila vazia, o runner recusa a mutação antes de criar backup. Depois da liberação, o ensaio prossegue. Os testes dirigidos passaram **2/2**. O transporte e as credenciais são inteiramente sintéticos; a chamada em voo ocorre somente em memória. A ausência de transmissão externa não prova contenção de processos antigos, outros hosts ou chamadas reais já iniciadas; a resolução de resultados incertos permanece responsabilidade operacional. O arquivo SQLite e seus diretórios continuam sujeitos à exigência de impedir renomeação/substituição concorrente. O catálogo `0003` é injetado apenas no teste; a CLI normal usa o catálogo instalado e não aceita um catálogo externo.

O checksum sintético da `0003` identifica apenas a implementação em memória deste teste e não é uma migration de produto nem uma autorização para alterar produção. Nenhum ambiente, banco operacional, provedor, deploy ou envio externo foi utilizado.

| Artefato | SHA-256 |
| --- | --- |
| `tests/forward-recovery-drill.test.mjs` | `fa057c42eac72613b8e0d0c00ffb8c67b3abdb713ad52e86ad7f7668b44dbb23` |
| `server/migrations/0002-campaign-approval.mjs` | `2088ec2df16c73d4b51ff7afed61efae82b8c90dec0f4debdada9f057c14084f` |
| `server/maintenance.mjs` | `fa98962d67243bc4e0e7f6d68da1b2441db57e7e58d60ff7ddbdc66f4e6c24d8` |
| `server/migrations/runner.mjs` | `37562760303078c2fca6e3434974b226d0010790290d028e24927399a5ddc17d` |
| `scripts/approval-audit-readonly.mjs` | `30a5d40ca8b65a915430aea5a725efaa020631a91e7a30e1beec800503c5cf08` |

Após a integração dos novos controles, lint, typecheck, suíte completa sem falhas e build passaram no estado local observado; o teste dirigido passou 2/2. Qualquer alteração posterior exige nova verificação. A Story permanece `InProgress` até revisão independente da contenção e da recuperação.
