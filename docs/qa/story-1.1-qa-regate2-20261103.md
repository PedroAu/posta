# QA independente — Story 1.1 — 03/11/2026

**Veredito:** FAIL para integridade do vínculo job → audiência aprovada. Esta é revisão técnica parcial; a story continua `InProgress` e o rollback funcional não foi considerado concluído.

## Achado HIGH: vínculo inserido não comprova participação no snapshot aprovado

Em uma fixture SQLite em memória, criei três contatos, atribuí a um deles a tag `Outro`, revisei/aprovei uma campanha que seleciona `Cursos` e enfileirei os destinatários selecionados. Em seguida, pela conexão SQLite da fixture, inseri um job novo para o contato excluído e uma linha nova em `campaign_job_approvals` para o job e a revisão previamente aprovada. A chamada `requireApprovedJob` retornou `true` para o destinatário fora da audiência:

```json
{"excludedContactTag":"Outro","allowed":true}
```

O teste não chamou provedor real e não demonstra que alguma rota HTTP permita essas inserções. A reprodução exige capacidade de escrita direta nas tabelas SQLite. No entanto, demonstra que o mecanismo de integridade do vínculo, mesmo após as proteções de UPDATE/DELETE/REPLACE, não verifica que uma linha recém-inserida corresponde a um destinatário e conteúdo do snapshot aprovado. A guarda pontual junta vínculo, job, revisão, aprovação e contato, mas não confere membership no snapshot nem o conteúdo original no momento da criação do vínculo. Isso limita a alegação de que todo job aceito pela guarda corresponde exatamente ao que foi aprovado.

**Ação recomendada:** definir a fronteira de confiança e garantir, no contrato persistido e em sua criação atômica, que cada vínculo corresponda a destinatário e conteúdo materializado autorizados pela revisão; a guarda deve falhar fechada quando não houver essa evidência. Acrescentar testes de injeção de vínculo/job fora da audiência, conteúdo divergente, tenant cruzado, concorrência e preservar a verificação pontual com benchmark sintético. Não supor que um hash não verificado ou apenas a imutabilidade posterior do vínculo prove sua origem.

## Revisão do achado anterior e cobertura

- A correção do `UPDATE OR REPLACE` anterior está coberta por testes de colisão em ID, token e tupla de unicidade com `foreign_keys` e `recursive_triggers` ligados/desligados. Os testes dirigidos passaram; isso não prova todas as mutações possíveis.
- Testes dirigidos executados: `node --test tests/migration-approval-schema-safety.test.mjs tests/campaign-approval-api.test.mjs tests/campaign-approval-queue.test.mjs tests/campaign-approval-cli.test.mjs tests/campaign-approval-inspection.test.mjs tests/campaign-approval-rollback-concurrency.test.mjs` — **23/23 passaram**, zero skips.
- Os testes dirigidos existentes cobrem autenticação e isolamento por tenant na API/CLI, sessão temporária e logout, inspeção paginada, recusa de redirects, concorrência entre processos na aprovação e recusa do rollback físico com histórico. A presente revisão não comprova rollback funcional, contenção do processo antigo, restauração em produção ou envio real.
- CodeRabbit desabilitado na configuração do projeto; revisão manual. Não foi executada suíte completa nesta revisão.

## Proveniência dos bytes revisados (SHA-256)

| Arquivo | SHA-256 |
| --- | --- |
| `server/migrations/0002-campaign-approval.mjs` | `d116b0ca5b03117ddb3e69ad9f8e680bf84c104af442bd1502772ba4df5d36c0` |
| `server/campaign-approvals.mjs` | `7cae995bfca1336ea9aac68587dc05ee0e62edbded06ea69c9365bf03037228c` |
| `server/app.mjs` | `32ebe7ed7e430a0f7a2e94bf4094ff9e843d94c1455f322130a3e5fc2b6d2c7a` |
| `scripts/campaign-approval-cli.mjs` | `bda7d57e199b642f6b44909a1bc30012975622841906e7e32fcd99a96050d9c9` |
| `tests/migration-approval-schema-safety.test.mjs` | `342915a88f7bb05494a619ec2dad776f1b6a7c24549ab66942c247c17cda98d7` |
| `tests/campaign-approval-queue.test.mjs` | `aadc16f29ffa823717e79de8e1cbc415b5926c7a2f65f4ec8c1a515f6f325b1a` |

Não foram alterados story, código, ambiente, banco operacional ou gates de envio. Qualquer mudança nos arquivos revisados exige nova avaliação sobre os hashes atualizados.
