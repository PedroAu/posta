# QA independente — migration 0004 de atribuição

**Data:** 2026-11-05  
**Resultado:** CONCERNS — rejeição de data/hora inválida incompleta.  
**Escopo:** 0004 local, runner e testes, SQLite `:memory:` e diretórios temporários sintéticos, sem dados operacionais ou rede.

## Achado — SQLite aceita hora inválida no CHECK de timestamp

`maintenance_operations.started_at` valida formato por `strftime('%Y-%m-%dT%H:%M:%fZ', value) IS value`. Em Node 25.8.1/SQLite local, inseri uma operação com `2026-11-05T24:59:59.999Z`: o INSERT foi aceito com `PRAGMA foreign_keys=ON` e `OFF`, pois `strftime` reproduz essa string embora a hora 24 com minutos/segundos não represente instante ISO válido. A mesma expressão é usada em `ended_at` e em `started_at`/`finished_at` das tentativas. A ADR-016 exige rejeitar timestamps inválidos; os testes atuais cobrem ausência de `T`/`Z`, mas não essa classe.

Recomendo exigir explicitamente horas `00`–`23`, além da checagem já existente, e testar INSERT/UPDATE de todos os campos temporais com hora 24, datas inexistentes, minutos e segundos fora do intervalo, formato UTC canônico válido, e ambos os modos de FKs. Revalidar os bytes finais e o catálogo. Isto não demonstra que o runtime gere esse valor: a integração V2 ainda não existe.

## Verificações realizadas

- `node --test tests/maintenance-attribution-migration.test.mjs tests/migrations.test.mjs`: **26/26 PASS**, exit 0, incluindo FKs ON/OFF, `uncertain`, colisões e REPLACE conforme os testes existentes.
- Fixture adicional em arquivo temporário: apliquei 0001–0003, inseri uma identidade SNS sintética, ativei manutenção e apliquei 0004. O hash de `captureProtectedState` foi idêntico antes/depois; o banco e backup anterior continham um registro SNS e o backup retornou `integrity_check=ok`. Isso não demonstra testes abrangentes de restauração, crashes ou concorrência de novos leases.
- A 0004 é somente schema: não integra a admissão V2, o worker, o teste SES ou saída da manutenção. Não se comprovou que uma operação aberta corresponda a lease real, que criação de tentativa ocorra atomicamente no claim, nem que estado `prepared` de processo morto seja reconciliado. Os testes SQL usam conexões de fixture e não provam concorrência entre processos para essa integração futura.
- O backup do ensaio cobre estado **anterior** à 0004; backup/restauração posterior com tabelas 0004 não vazias e alterações dos seus hashes ainda requerem ensaio explícito para satisfazer integralmente a ADR. Gates finais e revisão do runtime permanecem pendentes.

## Proveniência

| Arquivo | SHA-256 |
| --- | --- |
| `server/migrations/0004-maintenance-attribution.mjs` | `a6b014347578aff80dcd44c662d72d134546942d1c9a83e0d62c617a8c46494d` |
| `server/migrations/0003-sns-event-identity.mjs` | `539507301bbc2b3a7a50bcda540aaca8aee5d5538dca7e0c6e2ccf88508fb68a` |
| `server/migrations/runner.mjs` | `d2dad3af3775bf33f2206d47297841f8f78689ced71b097f2883cb0d2c2f9c32` |
| `tests/maintenance-attribution-migration.test.mjs` | `c475e02bb2bb8ef75c00a7d600eb32f9c5c74b16b35c30bf811ea69a0b6e89b4` |
| `tests/migrations.test.mjs` | `790770206d10d6d9ed70ca604a4c11c5fcf148d762b7a141e067971954fb2f54` |

Revisão restrita a estes bytes; qualquer alteração posterior exige rechecagem. Nenhuma migration operacional, liberação de manutenção ou envio foi realizado.
