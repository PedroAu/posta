# Rechecagem independente — migration 0004

**Data:** 2026-11-05  
**Resultado:** PASS parcial para timestamp e restauração dos cenários examinados; não é gate da Story 1.1 nem autorização de operação.  
**Escopo:** schema 0004 e runner locais, SQLite em memória e arquivos temporários sintéticos; nenhuma base operacional ou rede.

## Timestamp e constraints

A nova expressão valida hora `00`–`23` e normaliza calendário antes de comparar o instante com a string UTC canônica. A rechecagem independente executou dez casos de hora inválida, calendário inexistente, segundo inválido, offset e datas válidas, com FKs ON e OFF: **20/20 resultados esperados**, incluindo a reprodução anterior `24:59:59.999Z` agora rejeitada. Os testes do projeto também exercitam os quatro campos temporais, INSERT/UPDATE, data bissexta, FKs ON/OFF, `uncertain` e REPLACE. Essas verificações não provam todas as representações possíveis nem a fonte de relógio do host.

## Backup e restauração

Além do teste adicionado pelo desenvolvedor, executei ensaio independente em banco temporário após 0004: criei uma operação encerrada e uma tentativa `uncertain`, gerei backup consistente, copiei para outro arquivo e reabri em SQLite somente leitura. O hash `captureProtectedState` antes e após restauração foi igual; contei uma operação e uma tentativa incerta; `PRAGMA integrity_check=ok`. Não usei dados reais. O resultado não comprova durabilidade física, chaves, cobertura de eventos ou capacidade de recuperar o servidor operacional.

`node --test tests/maintenance-attribution-migration.test.mjs tests/migrations.test.mjs`: **30/30 PASS**, exit 0. A suíte inclui recusa de checksum antigo de 0004 e restauração após a migration. Não houve teste de sincronização física, fencing ou concorrência real da futura integração.

## Limites e próximos gates

- Os bytes revisados implementam schema e snapshot, sem admissão V2, claim, `send-test`, reconciliação ou saída de manutenção em runtime. SQL e testes não demonstram automaticamente que o lease de uma operação aberta existe, que a tentativa é criada no mesmo commit do claim, ou que tentativas incertas bloqueiam envio e saída.
- A 0004 é irreversível; ledger que registre checksum de uma versão anterior deve continuar recusado. Não inferir que o ambiente operacional tenha esta migration ou que possa recebê-la sem backup, contenção, preflight e autorização aplicáveis.
- A Story 1.1 permanece em andamento. Revisão da integração futura, prova de autoridade e fencing, ingresso durável e verificações no host continuam necessárias.

## Proveniência

| Arquivo | SHA-256 |
| --- | --- |
| `server/migrations/0004-maintenance-attribution.mjs` | `b51f4ba99afe976e5cb577497080b01f2483702531de28a3e73404d3ed36085a` |
| `server/migrations/0003-sns-event-identity.mjs` | `539507301bbc2b3a7a50bcda540aaca8aee5d5538dca7e0c6e2ccf88508fb68a` |
| `server/migrations/runner.mjs` | `d2dad3af3775bf33f2206d47297841f8f78689ced71b097f2883cb0d2c2f9c32` |
| `tests/maintenance-attribution-migration.test.mjs` | `26e80a003569b28fa7adf8f3e666c01a9e1cdba7cc34d40453c406e773adf95a` |
| `tests/migrations.test.mjs` | `790770206d10d6d9ed70ca604a4c11c5fcf148d762b7a141e067971954fb2f54` |

Rechecagem restrita aos bytes acima. Não se autorizam migration operacional, implantação, liberação de manutenção ou envio.
