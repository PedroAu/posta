# Story 1.1 — Invalidação em colisões de contatos

Em 2026-11-03, revisão QA reproduziu `UPDATE OR REPLACE` de contato entre organizações que removia outro contato sem invalidar suas aprovações quando `foreign_keys` e `recursive_triggers` estavam desligados. Não foi demonstrada exploração por rota HTTP.

Uma trigger `BEFORE UPDATE` agora identifica os tenants de contatos diferentes da linha atual que colidem com o ID ou a chave `(tenant,email)` proposta e invalida suas revisões e aprovações antes da possível substituição. As triggers existentes tratam os tenants da linha antiga e nova, e colisões de `INSERT OR REPLACE`. A trigger também é removida no `down` físico autorizado para schema vazio.

O teste sintético cobre 32 combinações: quatro configurações de `foreign_keys` e `recursive_triggers` com colisões em ID, chave composta e ambas, tanto em UPDATE quanto INSERT, além de atualização normal e reversão. Confere que o tenant não afetado permanece válido. Testes dirigidos: 9/9. `npm run lint`, `npm run typecheck`, `npm test` e `npm run build` terminaram com exit 0 no estado desta alteração. A suíte usa fixtures; não comprova operação real.

Hashes SHA-256 dos arquivos verificados:

- `server/migrations/0002-campaign-approval.mjs`: `67aa6ec8314c2cec3d456bb239653a66a46e7c44b8ebea24ab0d8694a2d78d02`
- `tests/migration-approval-schema-safety.test.mjs`: `64a44f8f5118af7b9c32c1afdfa558045af792757b008925294585396c28fa1a`

`0002` mudou de checksum. Não atualizar silenciosamente o ledger de bancos migrados. A correção depende de revisão independente; a Story 1.1 permanece `InProgress`, e rollback funcional e uso real não são comprovados por esta evidência.
