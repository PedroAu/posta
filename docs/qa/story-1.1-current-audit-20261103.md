# Story 1.1 — auditoria independente de estado

- **Data:** 2026-11-03
- **Responsável:** @qa (revisão local independente)
- **Resultado:** implementação ainda em `InProgress`; **não há gate final**. O rollback funcional da release anterior continua não comprovado.
- **Escopo:** arquivos locais, testes sintéticos; CodeRabbit desabilitado na configuração do projeto. Nenhum dado operacional ou provedor real foi usado.

## Verificações

- `node --test tests/campaign-approval-api.test.mjs tests/campaign-approval-queue.test.mjs tests/campaign-approval-contract.test.mjs tests/campaign-approval-rollback-concurrency.test.mjs tests/campaign-approval-inspection.test.mjs`: **14/14**, sem skips.
- `node --test tests/migration-approval-schema-safety.test.mjs tests/campaign-entity-collision.test.mjs tests/approval-audit-readonly.test.mjs tests/campaign-approval-cli.test.mjs`: **16/16**, sem skips.
- `npm run lint`, `npm run typecheck` e `npm run build`: **PASS**.
- `npm test`: **127/127**, sem falhas, cancelamentos ou skips.
- A inspeção dos caminhos de enfileiramento e worker confirmou verificações de revisão e elegibilidade em pontos distintos; os testes incluem simulação, aprovação vencida, invalidação, adulteração, isolamento por tenant e concorrência em duas conexões/processos. Não se demonstrou garantia sobre chamada externa já iniciada.
- O teste de rollback com histórico comprova que `down` é recusado sem apagar os grupos protegidos; o teste do leitor inclui autenticação, isolamento e restauração em cópia. Essas provas **não demonstram** contenção nem inicialização segura da release anterior.

## Pendências identificadas

1. **Rollback funcional:** permanece sem prova da inicialização da release anterior original sem worker, ingresso mutável e transmissão, da leitura dos dados legados sob essa contenção e da preservação do schema `0002`. A evidência de canários informa que timers e outro processo Node permaneceram possíveis. Não executar a release antes dos gates da ADR-004; não converter a recusa do `down` em aprovação do rollback.
2. **Gate independente final:** a Story segue `InProgress`, com tasks abertas e sem QA Results. É necessário gate @architect e revisão QA completos para os bytes finais depois de concluir o rollback e qualquer correção. Os testes deste relatório são evidência parcial, não aprovação funcional.
3. **Rastreabilidade do registro:** o Dev Agent Record e a File List contêm entradas históricas que descrevem integração/CLI como pendentes e contagens antigas. Preservam a cronologia, mas necessitam de reconciliação pelo executor após estabilização; não devem ser usados isoladamente como estado final.
4. **Operação:** a migration `0002` permanece local; revalidar seu checksum, compatibilidade e procedimento de cópia/restauração antes de qualquer aplicação autorizada em banco real. A Story 0.1 exige quiescência contra substituição/renomeação concorrente do arquivo SQLite.

Nenhuma nova falha explorável foi reproduzida nesta auditoria limitada. Os testes não comprovam entrega por provedor, deploy ou prontidão de produção. O painel completo e agendamento real pertencem a stories posteriores.

## SHA-256 dos arquivos inspecionados

| Arquivo | SHA-256 |
| --- | --- |
| `server/campaign-approvals.mjs` | `f630687d6dd4cb9602f05aca1f171d1b517b9c1a65b1d3cf324e40d9fe41534d` |
| `server/campaign-approval-contract.mjs` | `84f89e16bfcee8d1a8763eb3574ae68788a2076947b0e7da149d732a1bb60cfe` |
| `server/app.mjs` | `81eda97a20196aea290697aa7656d774d38af861e0c816afee4bea6fd359bcfd` |
| `server/migrations/0002-campaign-approval.mjs` | `2088ec2df16c73d4b51ff7afed61efae82b8c90dec0f4debdada9f057c14084f` |
| `scripts/campaign-approval-cli.mjs` | `bda7d57e199b642f6b44909a1bc30012975622841906e7e32fcd99a96050d9c9` |
| `scripts/approval-audit-readonly.mjs` | `8db5c91d0563ca66972624413c06f0c7c12d8fec33bda820dab4b2394e89b2a3` |
| `docs/stories/1.1.story.md` | `ae80bc0a0fc6c516448ff7de5900565d42e18b5f55368c90009a83f5ad705aa9` |

Hashes são da leitura durante esta auditoria; qualquer alteração posterior invalida o resultado para os novos bytes.
