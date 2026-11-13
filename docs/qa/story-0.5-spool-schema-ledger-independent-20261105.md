# QA independente — ledger e catálogo do spool

**Data:** 2026-11-05  
**Resultado:** PASS parcial para bytes do checksum do ledger; FAIL parcial para bytes da definição SQL do catálogo.  
**Escopo:** Node 22.23.3, SQLite em memória e arquivo temporário, chave e dados sintéticos. Nenhuma alteração operacional.

## Rechecagem do ledger

A correção de [QA anterior](story-0.5-spool-checkpoint-independent-recheck-20261105.md) passou nos cenários de checksum alterado com NUL no meio ou final e checksum equivalente com classe SQLite `blob`: todos foram recusados com `managed schema version mismatch`. O validador agora verifica `typeof` e bytes exatos de `checksum`, além das classes inteiras e valores de `singleton` e `version`.

`npx --offline --yes node@22.23.3 --test tests/intake-spool-checkpoint.test.mjs tests/intake-managed-schema.test.mjs` passou **15/15**, exit 0. O teste do checkpoint cobre bytes inválidos e NUL para os campos TEXT aplicáveis, distingue TEXT/BLOB e recusa REAL. A implementação documenta agora que os limites `maxRows`/`maxBytes` não limitam o custo de sort/materialização interno ao SQLite anterior à iteração; não foi medida capacidade ou provada proteção contra exaustão de recursos.

## Achado — definição SQL com sufixo NUL é aceita

`catalogForManagedSpool` ainda lê `sqlite_schema.sql` como string JavaScript e compara a string normalizada. Em um banco temporário com schema válido, usei SQL privilegiado para anexar bytes à definição SQL:

```sql
PRAGMA writable_schema=ON;
UPDATE sqlite_schema
SET sql=CAST(CAST(sql AS BLOB)||X'006576696C' AS TEXT)
WHERE name='intake_spool_intents';
```

A definição passou de **436 para 441 bytes**, terminando em `006576696C`. A leitura JavaScript retornou somente a parte anterior ao NUL. `verifyManagedSpoolSchema` aceitou o catálogo; `computeSpoolCommitment` também retornou v2 e **o mesmo HMAC de antes** (`aad0d631f913a10adb5c78c4a576f41d8d335bfea595de5c018de816f1147d0d`). O resultado foi repetido após commit e reabertura do arquivo temporário. O ensaio original em memória também passou por `PRAGMA integrity_check(1)` na conexão existente.

O cenário exige SQL privilegiado `writable_schema` ou alteração direta/corrupção do banco e não demonstra exploração por HTTP ou capacidade de um usuário normal. Demonstra que o catálogo não é comparado pelos bytes completos e que o compromisso pode permanecer igual após alteração desses bytes. `clean` permaneceu `false`; não houve ACK operacional.

**Correção recomendada:** validar `typeof`, bytes completos e UTF-8 estrito das colunas relevantes de `sqlite_schema` antes de decodificar/normalizar; recusar NUL, bytes inválidos, nomes ou tipos incompatíveis. Comparar definições ao contrato versionado sem truncamento e testar bytes antes/depois da reabertura, incluindo tabela, índice e barreira. Não tratar a comparação de texto normalizado como prova de isolamento físico ou de ausência de DDL posterior.

## Proveniência

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/spool-checkpoint.mjs` | `3bd43ee3c3819ce0650d662f18bb47c1c949494c855aee44f1a631442bad284e` |
| `server/intake/spool-schema.mjs` | `84eae03a71bbb729b96c053df4128082a42c6eb285f2d654ea5fce6da4164524` |
| `tests/intake-spool-checkpoint.test.mjs` | `f80a25ffcf28eac429049c14be1ecb84fda1d774a23f23bd8b13c4966c6f1df3` |
