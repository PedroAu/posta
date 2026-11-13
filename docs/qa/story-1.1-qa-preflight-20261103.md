# QA preliminar — Story 1.1

- **Data:** 2026-11-03
- **Estado revisado:** InProgress; avaliação independente, não é gate formal.
- **Resultado:** FAIL recomendado para os bytes abaixo. Não usar os testes verdes como evidência de prontidão.
- **Escopo:** fixtures SQLite temporárias/`:memory:` e servidor local de teste; sem banco operacional, provedor externo, envio ou deploy.

## HIGH — exclusão e reinserção de job aprovado contorna vínculo imutável

A trigger `approval_job_content_immutable` protege `UPDATE`; `approval_job_no_replace_content` testa um JOIN com a linha existente em `jobs`. Não existe trigger que impeça `DELETE` de um job vinculado, e a reinserção depois de removida a linha não encontra o JOIN. Uma conexão SQLite com `foreign_keys=OFF` (padrão do SQLite em conexão não configurada) permite preservar um vínculo órfão e reinserir o mesmo ID com outro conteúdo.

**Reprodução isolada executada:** carregar `CURRENT_SCHEMA_SQL` e `APPROVAL_SCHEMA_SQL` em `:memory:` com `foreign_keys=OFF`; inserir tenant, contato elegível, campanha, revisão e aprovação válidas, job e vínculo; executar `DELETE` do job e `INSERT` com mesmo ID e assunto diferente. A chamada `requireApprovedJob` para o vínculo original retornou `true` com o assunto alterado:

```json
{"guard":true,"subject":"changed subject"}
```

A reprodução demonstra violação da integridade das proteções do schema em conexão sem enforcement de FK; **não** demonstra uma rota HTTP explorável. Recomenda-se impedir exclusão de jobs vinculados e inserção quando já existe vínculo para o ID, independentemente de `foreign_keys` e `recursive_triggers`; testar `DELETE`/reinserção, `INSERT OR REPLACE`, todas as conexões relevantes e permanência da capacidade legítima de atualizar estados operacionais.

## Pendências de aceite e limites

- ADR-003 e parecer PO exigem comprovar rollback funcional com contenção do binário anterior, restauração com manifesto e comparação integral da fixture. O teste atual comprova recusa de `down` com histórico, não rollback funcional. O leitor usa SQLite read-only e valida sessão/tenant; a cópia restaurada do teste usa `backup-sqlite.py` diretamente e **não** verifica manifesto.
- A origem/revisão real do binário anterior e sua contenção não foram demonstradas. Git local sem commit não equivale à inexistência de artefato em outros lugares, mas impede atribuir uma release anterior a este checkout sem prova adicional.
- A CLI recebe credenciais por stdin e não as imprime no caminho de erro examinado; interrupção ou falha de rede pode impedir logout de sessão temporária. Sua revogação é tentativa, não garantia em falhas de processo.
- O teste de duas aprovações concorrentes usa dois processos e verifica um registro idempotente. A janela entre última checagem e chamada externa não é atomicamente reversível; teste controlado cobre claim, não prova cancelamento de chamada já iniciada.
- Estado da story, gate técnico, materialização de `0002`, validação de uso real e migração operacional são etapas distintas. Esta revisão não autoriza uso em produção.

## Execuções

`node --test tests/approval-audit-readonly.test.mjs tests/campaign-approval-api.test.mjs tests/campaign-approval-queue.test.mjs tests/campaign-approval-rollback-concurrency.test.mjs tests/campaign-approval-cli.test.mjs tests/migration-approval-schema-safety.test.mjs`: **20/20 PASS**, zero skip. Isso não cobre a reprodução HIGH acima nem prova rollback funcional.

Foram inspecionados o leitor read-only, CLI, serviço de aprovação, proteção do worker/claim, migration e testes direcionados. Não foram executados os quatro gates completos nesta revisão preliminar.

## Proveniência SHA-256

| Arquivo | SHA-256 |
| --- | --- |
| `scripts/approval-audit-readonly.mjs` | `8db5c91d0563ca66972624413c06f0c7c12d8fec33bda820dab4b2394e89b2a3` |
| `scripts/campaign-approval-cli.mjs` | `bda7d57e199b642f6b44909a1bc30012975622841906e7e32fcd99a96050d9c9` |
| `server/campaign-approvals.mjs` | `7cae995bfca1336ea9aac68587dc05ee0e62edbded06ea69c9365bf03037228c` |
| `server/migrations/0002-campaign-approval.mjs` | `7a6250173ef31287d236edf827182041cac2e9c64f99a05c5ab2ea034a203d3a` |
| `server/app.mjs` | `32ebe7ed7e430a0f7a2e94bf4094ff9e843d94c1455f322130a3e5fc2b6d2c7a` |

Recalcular os hashes e repetir os testes depois de qualquer alteração. A story e seu status não foram modificados nesta auditoria.
