# QA funcional independente — carregador main V3

Data: 02/12/2026. Story 1.2, recorte local de carregamento e recuperação causal.

Em Linux isolado com `node:22.23.5-bookworm`, rede desativada e fontes somente leitura, passaram 18/18 testes de loader V3, fonte histórica, contratos de migração e proveniência. No host Node 25.8.1, passaram 41/41 testes do contexto principal, incluindo compatibilidade dos caminhos anteriores, operações de consentimento e agenda, validação de relógio e cenários de recuperação. Não houve envio ou acesso AWS nessa verificação.

O teste V3 reconstitui a gênese a partir da fonte, confirma a operação no gateway e reabre com head avançado. Os casos negativos recusam finalização viva incerta, mudanças na fonte ou evidências, leitura V3 como V2, PREPARED de outra operação e mutação normal durante recuperação. Uma confirmação concorrente é observada sem outra reserva ou repetição de efeito. A autoridade e a sessão do supervisor usadas nesses testes são sintéticas.

Não houve achado funcional confirmado no recorte examinado. A reabertura do teste V3 ocorre no mesmo processo; não prova reinício entre processos após commit físico. A seleção, o launcher e a composição systemd V3, a confirmação da autoridade AWS atual e o aceite AC9 continuam pendentes. A contraprova de captura SQL interrompida por bloqueio automático anterior não integra este parecer.

## Arquivos observados

- `server/intake/operational-main-coordinator-context-engine.mjs` — SHA-256 `3ab06ae8b50a86d1d4073327991dbb15307b88f9745431a7b8f4f434c5f71c2f`.
- `tests/operational-main-v3-context.test.mjs` — SHA-256 `8eb14668cc87e7821d2b20cc68e414458fb21823b20703c20a8adaab82766b4c`.
- `tests/operational-main-coordinator-context.test.mjs` — SHA-256 `9713e4ccda9086274c20cb92d5aad41138a5db3bd7e718c98d2c866b717d0f92`.
- `server/intake/main-checkpoint-migration-provenance.mjs` — SHA-256 `b8575571bdfe3f4ac02f69ef1ddac180872abb92e6c66730992f4777f7d8e659`.
- `server/intake/main-checkpoint-migration-contract.mjs` — SHA-256 `0e9fcc7b644807107d40856237b1ff2415349d39eacda38c3317d7c9c9ec5bc3`.
