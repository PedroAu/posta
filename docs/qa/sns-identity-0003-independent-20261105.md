# Revisão independente — identidade SNS e migration 0003

**Data:** 05/11/2026  
**Resultado:** FAIL parcial para vínculo destinatário/job; não é avaliação operacional.

## Achado

`mapping_digest` vincula somente o conjunto ordenado de pares `(tenant, job.id)`, sem a associação de cada email ao job. Em `:memory:`, com schemas das migrations 0002 e 0003 aplicados, dois jobs legados sem vínculo de aprovação tinham o mesmo `provider_id`, tenants distintos e destinatários A e B. Uma reclamação assinada sintética para A e B retornou `duplicate:false` e gerou duas supressões. Alterei os emails dos jobs entre si e repeti **o mesmo envelope**: retornou `duplicate:true` e gerou duas supressões adicionais, agora em tenants trocados.

Os triggers da 0002 protegem conteúdo de jobs que têm vínculo de aprovação; não impedem a alteração direta demonstrada nos jobs legados sem vínculo. O cenário usa alteração direta local, não demonstra que o fluxo HTTP permita trocar emails ou qualquer efeito de produção. Ainda assim, a identidade do mapeamento declara equivalência para associação diferente e, no retry, reaplica efeitos diferentes.

Recomenda-se vincular tuplas ordenadas `(email normalizado, tenant, job.id)` ao digest versionado; testar troca de destinatários entre jobs legados e cruzamento de tenants, sem mudança em efeitos e sem sucesso em divergência. Identidades previamente criadas com digest anterior não podem ser reinterpretadas como novo formato nem ter digest preenchido silenciosamente: exigir versão distinta e tratamento explícito fail-closed para dados legados e migrations/checksums já aplicados.

## Verificações

`node --test tests/ses-events.test.mjs tests/platform.test.mjs tests/sns-event-identity-migration.test.mjs tests/migrations.test.mjs`: **65/65, exit 0**. Os testes incluem migration 0003 em fixture, manutenção, backup, preservação do marcador legado, schema e triggers de identidade, além da recusa de down e correlação de eventos. Essa execução não comprova uso em host real, durabilidade física, retenção, exclusão de acesso direto ou testes exaustivos com `foreign_keys=OFF`.

O digest do evento considera os campos assinados e o `Message` original; o marcador anterior sem digest é recusado pelo caminho atual. Na inspeção, a tabela adicional integra o snapshot protegido de feedback. Nenhum dado operacional ou conexão externa foi usado.

## SHA-256

| Arquivo | Hash |
| --- | --- |
| `server/ses-events.mjs` | `fed260d0391ae572379af08109af88d1467bf63b6fa1df5238d2a70fa1f7288d` |
| `server/migrations/0003-sns-event-identity.mjs` | `719c63702ed53c18005d16322689ff4e1260e7968d95b1a9581f71c682a36544` |
| `server/migrations/runner.mjs` | `1314c56c507b3187132c60cbeae7cd6f255ca7fe23ddca9e22bf37d07e104d0f` |
| `tests/ses-events.test.mjs` | `358cd2e8fe0e2cf75e7fdfaa06f5617567a25b2c3c7db63647328f57e191bc55` |
| `tests/sns-event-identity-migration.test.mjs` | `0bd42471174e1624a31db3498f94e505b240a5fc88e5c42b13615e586b6ef318` |
