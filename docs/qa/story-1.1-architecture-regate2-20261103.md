# Story 1.1 — segunda revisão arquitetural independente

- Data: 2026-11-03
- Estado da story revisada: `InProgress`
- Veredito: **FAIL — critérios de rollback e evidência de concorrência ainda não demonstrados**
- Escopo: código e testes locais nos hashes abaixo; sem banco operacional, serviços externos ou envio real.

## Correções dos achados anteriores

Os testes dirigidos executados nesta revisão passaram **18/18**, incluindo preservação da semântica de literais SQL na validação de 0002 e `INSERT OR REPLACE` em campanha e job aprovado com `recursive_triggers=OFF`. Os casos de substituição de contato e tenant, inspeção autenticada/paginada, CLI e proteção de fila também passaram. Isso confirma as reproduções cobertas, não uma prova exaustiva contra todos os acessos diretos ao SQLite.

Uma execução isolada adicional com banco temporário aplicou pelo runner as migrations `0001` e `0002` e reverteu `0002` com tabelas de revisão vazias; o schema voltou a `0001` e o preflight registrou banco pronto. Teste ad hoc com duas requisições HTTP simultâneas para aprovar a mesma revisão na mesma instância obteve duas respostas 200 com o mesmo ID e uma única linha de aprovação. O servidor e o banco dessa prova compartilham processo/conexão; isso **não** demonstra concorrência real entre processos ou conexões de aplicação distintas.

## Bloqueios para o gate

### ARCH-1 — rollback com histórico não cumpre o contrato declarado

Story 1.1, seção **Migração, rollback e gates**, exige que rollback preserve versões e aprovações como somente leitura; a tarefa também exige exercitar migration/rollback com histórico, drafts, jobs e supressões. `0002-campaign-approval.mjs` declara `reversible: true`, mas `down()` lança erro quando qualquer revisão ou aprovação existe e só remove as tabelas quando estão vazias. Reprodução em SQLite de memória: após criar uma revisão sintética, `down()` retornou `Rollback recusado: revisões ou aprovações existem; preserve o histórico` e deixou uma linha. O comportamento protege os dados por recusa, mas **não executa um rollback preservando histórico consultável como somente leitura**; o caminho vazio verificado acima não cobre o caso de negócio exigido.

É necessário implementar e testar a estratégia prevista ou obter uma decisão arquitetural e ajuste formal da story para uma alternativa de correção forward, antes de declarar o AC atendido. Nenhuma alteração de checksum existente deve ser feita silenciosamente em bancos já migrados.

### ARCH-2 — cobertura formal de concorrência e migração representativa ausente

O AC7 exige teste de dupla aprovação concorrente. A prova ad hoc acima é útil, mas os testes versionados não exercitam duas aprovações concorrentes em conexões/processos separados. O teste `outra conexão não altera audiência durante claim...` cobre lock de alteração de contato, não duas aprovações simultâneas. Também não há teste versionado que aplique `0002` pelo runner sobre fixture representativa e execute o rollback permitido, comparando drafts, jobs, histórico e supressões conforme a Story 1.1. Os testes de aprovação aplicam `APPROVAL_SCHEMA_SQL` diretamente em memória.

Adicionar testes reproduzíveis de duas conexões/processos, criação/edição concorrente versus aprovação/fila e integração do runner com dados sintéticos representativos, incluindo falhas e rollback com histórico. Não contar a prova de mesmo processo como cobertura multiprocesso.

## Observações de segurança e desempenho

- O worker usa vínculo `job → revisão`, verifica janela e elegibilidade em consulta pontual no claim e imediatamente antes do adaptador. A checagem anterior à chamada não pode cancelar uma chamada externa já iniciada; essa fronteira precisa continuar explícita.
- A inspeção paginada usa tenant da sessão e testes negativos para acesso cruzado, limite e `no-store` passaram nos arquivos revisados. Não se verificou uma avaliação de privacidade completa.
- A CLI autentica por stdin e tenta revogar sessão temporária. Falha de rede/interrupção pode impedir logout; isso está documentado e não prova expiração ou revogação no servidor publicado.
- O microbenchmark pontual informado pelo desenvolvimento não equivale a um processamento completo de 15 mil jobs nem prova capacidade do ambiente operacional.
- CodeRabbit está desabilitado na configuração local; revisão foi manual. O gate formal de QA e testes completos da story não foram executados por esta revisão.

## Hashes dos arquivos examinados

| Arquivo | SHA-256 |
| --- | --- |
| `server/migrations/0002-campaign-approval.mjs` | `7a6250173ef31287d236edf827182041cac2e9c64f99a05c5ab2ea034a203d3a` |
| `server/campaign-approvals.mjs` | `7cae995bfca1336ea9aac68587dc05ee0e62edbded06ea69c9365bf03037228c` |
| `server/campaign-approval-contract.mjs` | `84f89e16bfcee8d1a8763eb3574ae68788a2076947b0e7da149d732a1bb60cfe` |
| `server/app.mjs` | `32ebe7ed7e430a0f7a2e94bf4094ff9e843d94c1455f322130a3e5fc2b6d2c7a` |
| `scripts/campaign-approval-cli.mjs` | `bda7d57e199b642f6b44909a1bc30012975622841906e7e32fcd99a96050d9c9` |
| `tests/migration-approval-schema-safety.test.mjs` | `e99c074654e7b9e08804a97016f7e29da209d0fc80450305bd55f18ceb25790f` |
| `tests/campaign-approval-queue.test.mjs` | `aadc16f29ffa823717e79de8e1cbc415b5926c7a2f65f4ec8c1a515f6f325b1a` |
| `tests/campaign-approval-inspection.test.mjs` | `07122f7f536d54e590f265a129f39a29cf1c69744b8c0a1cf0ead414f93337bf` |
| `docs/stories/1.1.story.md` | `c609e935525158801aee06ed59aeb6af4aa8e44ec0d90b7e9517d69ec95dcbdc` |

O parecer se aplica aos bytes acima. Alterações posteriores exigem nova revisão. Nenhum status de story foi modificado.
