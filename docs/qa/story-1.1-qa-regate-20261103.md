# QA independente — Story 1.1: integridade de jobs vinculados

- **Data:** 2026-11-03
- **Veredito:** **FAIL** para os bytes abaixo; revisão específica, não é gate formal da story.
- **Escopo:** SQLite e API de teste em memória com transporte sintético. Nenhum banco operacional, provedor externo ou envio foi utilizado.

## HIGH — `UPDATE OR REPLACE` permite trocar um job aprovado

O achado anterior de `DELETE` seguido de reinserção está corrigido: `approval_job_no_delete_content` recusa exclusão de um job vinculado, e `approval_job_no_replace_content` recusa sua recriação. Os testes confirmam também `INSERT OR REPLACE`, alteração de ID e combinações de `foreign_keys` e `recursive_triggers`.

Entretanto, `approval_job_content_immutable` verifica apenas se **OLD.id** está vinculado. Com `foreign_keys=OFF` e `recursive_triggers=OFF`, um job não vinculado pode executar `UPDATE OR REPLACE` para assumir o ID, modo e token de um job vinculado. O SQLite remove implicitamente o registro conflitante sem disparar a trigger de exclusão; a linha alterada passa a ocupar o ID do job aprovado. O vínculo original permanece.

**Reprodução independente:** criei revisão e aprovação válidas, enfileirei um job com transporte sintético, inseri outro job não vinculado com assunto `tampered`, modo e token diferentes e executei `UPDATE OR REPLACE` para transferir para ele o ID, modo e token do job aprovado. Resultado:

```json
{"error":null,"subject":"tampered","allowed":true}
```

`allowed` é o retorno de `requireApprovedJob` para a revisão original. Isso demonstra que a proteção em camada SQLite não garante a imutabilidade declarada em conexão com essas opções desligadas. **Não foi demonstrada uma rota HTTP que permita executar esse SQL.**

**Correção recomendada:** recusar também alterações em job não vinculado que conflitem com qualquer chave única de um job vinculado (ID, token e tupla campanha/contato/modo), independentemente de `foreign_keys` e `recursive_triggers`; cobrir `UPDATE OR REPLACE`, mutações parciais e combinações de PRAGMA. Preservar alterações operacionais legítimas de jobs.

## Verificações executadas

- `node --test tests/migration-approval-schema-safety.test.mjs tests/campaign-approval-queue.test.mjs tests/approval-audit-readonly.test.mjs tests/campaign-approvals.test.mjs`: **19/19 PASS**, zero skips. Esses testes não cobrem o bypass acima.
- A revisão também inspecionou os vínculos e as triggers de campanha, contato e tenant; os testes existentes cobrem `REPLACE` com `recursive_triggers=OFF` e transferência de contato entre tenants.
- O rollback funcional e sua contenção não foram reavaliados nesta rodada; permanecem sujeitos à evidência independente própria.

## Hashes revisados

| Arquivo | SHA-256 |
| --- | --- |
| `server/migrations/0002-campaign-approval.mjs` | `1f7a8915a4cb066658737b3a30d5eb3878372fa62b7e8e19f91e969c5330c7bf` |
| `server/campaign-approvals.mjs` | `7cae995bfca1336ea9aac68587dc05ee0e62edbded06ea69c9365bf03037228c` |
| `server/app.mjs` | `32ebe7ed7e430a0f7a2e94bf4094ff9e843d94c1455f322130a3e5fc2b6d2c7a` |
| `tests/migration-approval-schema-safety.test.mjs` | `82540c8e8feeab959b518d11df3210a8b09922e14a2431c64684557d45b61b95` |
| `scripts/approval-audit-readonly.mjs` | `8db5c91d0563ca66972624413c06f0c7c12d8fec33bda820dab4b2394e89b2a3` |

A Story 1.1 permanece em andamento; este parecer não altera seu status e não comprova prontidão de produção.
