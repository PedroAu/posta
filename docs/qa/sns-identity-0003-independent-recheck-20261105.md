# Rechecagem independente — identidade SNS versão 2

**Data:** 05/11/2026  
**Resultado:** PASS parcial da correção de vínculo destinatário/job; não é liberação operacional.

Reproduzi a fixture do parecer anterior com schemas 0002 e 0003, dois jobs legados em tenants distintos e o mesmo evento de reclamação. O primeiro processamento aplicou duas supressões; após trocar os endereços dos dois jobs, a repetição retornou `{retry:true}` e a contagem de supressões permaneceu dois. O digest v2 inclui email normalizado, tenant e ID do job. O teste da implementação cobre também que uma identidade v1 é recusada e não é regravada.

Com `foreign_keys=OFF` e `recursive_triggers=OFF`, as tentativas de `UPDATE`, `DELETE` e `INSERT OR REPLACE` sobre uma identidade existente foram recusadas. Esses triggers não defendem contra ator capaz de alterar o schema ou arquivo SQLite diretamente.

`node --test tests/ses-events.test.mjs tests/platform.test.mjs tests/sns-event-identity-migration.test.mjs tests/migrations.test.mjs`: **67/67, exit 0**. A suíte cobre backup anterior à migration, preservação de marcador legado, recusa de down e diagnóstico de checksum divergente para a 0003 experimental anterior. A edição da migration não constitui atualização automática de banco que a tenha aplicado: a fixture correspondente bloqueia o avanço; sua eventual recuperação requer procedimento forward revisado, sem editar checksum silenciosamente.

O parecer cobre os cenários locais descritos, não comprova fence, durabilidade física, recepção em manutenção, política de retenção ou aplicação em servidor real. Sem dados operacionais nem rede.

## SHA-256

| Arquivo | Hash |
| --- | --- |
| `server/ses-events.mjs` | `9734f0d1cf62cf5fa9d76b81739929cf6283eba9d8a53218c2786cfbaf8d3e8c` |
| `server/migrations/0003-sns-event-identity.mjs` | `539507301bbc2b3a7a50bcda540aaca8aee5d5538dca7e0c6e2ccf88508fb68a` |
| `server/migrations/runner.mjs` | `1314c56c507b3187132c60cbeae7cd6f255ca7fe23ddca9e22bf37d07e104d0f` |
| `tests/ses-events.test.mjs` | `e403032b11e1426096334d0833574be0007b00dffeab75a2c626d8d104ff3a48` |
| `tests/sns-event-identity-migration.test.mjs` | `eb6a49241c6c7365576f7ef7cc1e81f08e9cdac0f36439ced3898956c54b4b2a` |
