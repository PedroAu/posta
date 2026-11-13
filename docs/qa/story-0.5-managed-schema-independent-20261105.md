# Story 0.5 — QA independente do schema gerenciado

- **Data:** 2026-11-05
- **Resultado:** FAIL parcial; composição experimental sem liberação operacional.
- **Escopo:** SQLite em memória e arquivos temporários, sem acesso a dados ou serviços operacionais.

## HIGH — alias entre spool e banco principal é descoberto depois da escrita

`createRecoveryCoordinator` compara objetos de conexão, mas cria e confirma o schema do spool antes de `createUnsubscribeReplay` comparar a identidade física dos arquivos. Reproduzi com duas conexões para o mesmo arquivo e, separadamente, com dois caminhos hardlink para o mesmo inode. Em ambos, a factory lançou `invalid replay configuration`, porém o banco compartilhado já continha `intake_managed_schema` e os oito objetos `intake_*` criados. Rejeição da factory, portanto, não garante ausência de mutação na base principal.

Validar identidade física e aliases das conexões **antes** de qualquer PRAGMA, DDL ou abertura que possa gravar; rejeitar conexão desconhecida ou incompatível. A comparação de caminhos/inodes é útil, mas não elimina TOCTOU nem substitui isolamento do host. Acrescentar testes de mesmo caminho, hardlink e conexões diferentes que verifiquem conteúdo e schema inalterados. Não executar a reprodução no banco operacional.

## MEDIUM — objetos adicionais no namespace são aceitos como schema novo ou íntegro

Em SQLite em memória, criei `intake_future_legacy` com dado e sem ledger. `initializeManagedSpoolSchema` aceitou o banco, criou os objetos e registrou versão 1. Depois acrescentei um índice UNIQUE não previsto sobre `intake_spool_intents(tenant)`; a validação na reabertura também aceitou o catálogo. A verificação atual rejeita somente nomes esperados preexistentes e triggers em tabelas protegidas, não outros objetos do namespace ou índices adicionais. O índice reproduzido pode impor uma restrição que o schema previsto não contém. Isso contraria o contrato declarado de recusar spool legado sem versão e de validar o catálogo esperado; não demonstra exploração HTTP ou operação real.

Definir a allowlist explícita de objetos permitidos, incluindo a barreira cuja abertura tem ledger separado, e recusar objetos extras ou schema legado desconhecido antes de registrar versão. Comparar também índices explícitos adicionais sobre as tabelas protegidas, sem confundir índices automáticos do SQLite. Acrescentar testes de tabela legada desconhecida, índices adicionais e preservação de dados.

## Testes e limites

`npx --offline --yes node@22.23.3 --test tests/intake-managed-schema.test.mjs tests/intake-recovery-coordinator.test.mjs tests/intake-spool-store.test.mjs tests/intake-envelope.test.mjs`: **44/44 passaram, exit 0**. Os cenários adversariais acima não estavam na suíte. Não executei ensaios de EIO físico nem de perda de fence durante COMMIT; a composição não prova autoridade externa, fencing, ACK ou retomada operacional. Nenhum runtime foi alterado nesta revisão.

## SHA-256

| Arquivo | Hash |
| --- | --- |
| `server/intake/spool-schema.mjs` | `463774f264062aabd8a31ce71c120a64720e30fd234c99e8524b2dd581314846` |
| `server/intake/recovery-coordinator.mjs` | `d8737fd933ae75c761ada7ecc38cae6785c77444707b84bdfed9d5231e4af191` |
| `server/intake/spool-store.mjs` | `a25d71e59d0050348b45cc3d4e08496e8fdb5c0ba72894672a410c72da91171e` |
| `server/intake/envelope.mjs` | `52b1f178dbc37cbb6fd67606b0b8c29cc2c20494f89206ad75650d00b85dad35` |
| `tests/intake-managed-schema.test.mjs` | `a632b821790d349f1821f9ed95c7606d22dcab972c5eb6da1a3e9402507372cc` |
