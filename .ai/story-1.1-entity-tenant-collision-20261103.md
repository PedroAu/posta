# Evidência parcial — colisões de entidades e tenants

Em 2026-11-03, foram adicionadas duas triggers à migration `0002`: uma identifica uma campanha que seria removida por colisão de ID em `UPDATE OR REPLACE` sobre `entities`; a outra invalida as identidades antiga e nova quando o ID de um tenant muda, antes de eventual substituição implícita. As duas operam mesmo com `foreign_keys` ou `recursive_triggers` desativados. O `down` vazio também remove as novas triggers.

O teste `tests/campaign-entity-collision.test.mjs` exercita as quatro combinações dessas PRAGMAs em oito cenários de entidade, incluindo colisões entre tenants, alteração de tipo/tenant/ID, `INSERT OR REPLACE`, mudança operacional que não invalida, template sem relação, e restauração posterior que não recupera a aprovação. Outro teste cobre mudança de ID de tenant com e sem colisão, além de operação legítima e tenant não afetado. Os dados são sintéticos em SQLite de memória.

Resultado sobre os bytes finais: testes dirigidos mais migrations **24/24**, `npm run lint`, `npm run typecheck`, `npm test` **127/127**, sem skips, e `npm run build` passaram. A migration tem SHA-256 `2088ec2df16c73d4b51ff7afed61efae82b8c90dec0f4debdada9f057c14084f`; o teste tem SHA-256 `2c920872c31e05e86de9fb86303fe0bf0f81030314cedd087467b17add78083e`.

Esta correção precisa de revisão independente. O checksum de `0002` mudou; não substituir silenciosamente o checksum de banco previamente migrado. A Story 1.1 permanece `InProgress`; rollback funcional e gate final continuam pendentes. Nenhuma migração operacional, alteração de ambiente, rede, provedor, envio ou deploy foi realizada.
