# Story 0.5 — correção parcial de identidade e deduplicação

**Data:** 2026-11-04. **Estado:** revisão independente pendente; não é uma aprovação operacional.

- Descadastro usa domínio de identidade com instalação, tenant, tipo e token; tenants distintos não se confundem.
- SNS usa domínio separado por instalação, tópico e mensagem; o mesmo par em tenant diferente continua sendo conflito, conforme ADR-011 §55. A primitiva aceita os tipos explícitos `sns` e `unsubscribe`, com dois e um campo de entrega, respectivamente; subtipos SNS devem ser normalizados pelo adaptador autenticador como `sns`.
- O primeiro uso ancora por instalação a identidade, época e verificador HMAC do material da chave de deduplicação em transação `BEGIN IMMEDIATE`. Alteração de ID, época ou material falha fechada; rotação/dual-read não foi implementada. Spool pré-âncora com registros ou conflitos exige migração explícita e não é adotado silenciosamente.
- Uma duplicata só é confirmada depois de autenticar o envelope armazenado. Falha de leitura/autenticação registra conflito e quarentena e não confirma duplicata; chave temporariamente indisponível também provoca quarentena conservadora.
- Testes incluem 12 casos dirigidos: isolamento por tenant para descadastro, conflito SNS entre tenants, alteração do ID/material/época, spool legado, envelope corrompido e dois processos concorrentes usando chaves distintas. `node --test tests/intake-spool-store.test.mjs`, `npm run lint` e `npm run typecheck` passaram localmente. A suíte completa e build não foram repetidos nesta correção parcial.

## Hashes revisáveis

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/spool-store.mjs` | `e08bf69892bb35fab0302436c9fb98e39b5b31b1beb8612aad9dee274a31573c` |
| `tests/intake-spool-store.test.mjs` | `e73b4b8ea101eac3fdd994d05271d7fbf6840c58a2027c1ccbd5246899eeac28` |

## Limites

O verificador não prova que o provedor de chaves, a identidade do filesystem ou o lock injetados sejam confiáveis. Não há mecanismo de rotação de dedup, factory de capacidade/fencing, replay integrado, quotas completas ou receptor HTTP validado. A tabela de guarda é parte desta implementação parcial; resta revisão independente de seu schema, restauração e integridade. Não houve acesso a banco operacional, segredo real, provedor ou envio.
