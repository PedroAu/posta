# Story 1.1 — revisão parcial de colisões e guarda

- **Data:** 2026-11-03
- **Revisor:** @qa
- **Veredito parcial:** PASS para os cenários locais examinados; não é gate formal da story.
- **Estado da story:** InProgress. Rollback funcional e validação integral continuam pendentes.

## Cenários verificados

`node --test tests/campaign-entity-collision.test.mjs tests/migration-approval-schema-safety.test.mjs tests/campaign-approval-queue.test.mjs tests/campaign-approvals.test.mjs`: **23/23 PASS**, sem skips.

- As duas reproduções do [regate 5](story-1.1-qa-regate5-20261103.md) estão cobertas: `UPDATE OR REPLACE` em entidade que colide com campanha de outro tenant e alteração/colisão do ID de tenant invalidam os registros afetados.
- O teste de entidades cobre oito operações em cada uma das quatro combinações de `foreign_keys` e `recursive_triggers`, incluindo tipo, tenant, ID, substituição, reversão e mudança apenas operacional. O teste de tenant cobre ID com e sem colisão nas quatro combinações. Eles verificam os tenants afetados e um não afetado.
- Os testes de schema cobrem substituição e alteração de jobs vinculados por chaves únicas e colisões de contatos nas quatro combinações. Os testes de guarda verificam vínculo, conteúdo, supressão, janela, invalidação e corrida entre conexões em cenários sintéticos.
- Reprodução adicional independente em SQLite `:memory:`: oito casos de `UPDATE OR REPLACE` e `INSERT OR REPLACE` em `suppressions`, em quatro combinações de PRAGMAs, invalidaram as aprovações dos tenants esperados. Essa amostra não é cobertura exaustiva de todas as operações.

Nenhuma falha nova foi reproduzida no escopo examinado. Não foi demonstrada transmissão real ou exploração HTTP. O relatório não aprova schema, produto, recuperação ou implantação; o rollback funcional da release anterior segue sem comprovação e a story não está pronta para gate final. Os testes usam fixtures e provedores simulados; nenhum banco operacional, credencial, provedor, rede externa, envio ou deploy foi usado. CodeRabbit está desabilitado; revisão manual.

## Hashes dos bytes examinados

| Arquivo | SHA-256 |
| --- | --- |
| `server/migrations/0002-campaign-approval.mjs` | `2088ec2df16c73d4b51ff7afed61efae82b8c90dec0f4debdada9f057c14084f` |
| `server/campaign-approvals.mjs` | `f630687d6dd4cb9602f05aca1f171d1b517b9c1a65b1d3cf324e40d9fe41534d` |
| `server/app.mjs` | `81eda97a20196aea290697aa7656d774d38af861e0c816afee4bea6fd359bcfd` |
| `tests/campaign-entity-collision.test.mjs` | `2c920872c31e05e86de9fb86303fe0bf0f81030314cedd087467b17add78083e` |
| `tests/migration-approval-schema-safety.test.mjs` | `64a44f8f5118af7b9c32c1afdfa558045af792757b008925294585396c28fa1a` |
| `tests/campaign-approval-queue.test.mjs` | `016536847b4a798e4107be8c8e1df2948b88a2192e2b893041165d1ea42b9ecc` |
