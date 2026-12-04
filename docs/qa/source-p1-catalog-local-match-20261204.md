# P1 MAIN — comparação local do catálogo SQLite (04/12/2026)

**Resultado: correspondência exata com a fixture legada V0.** O campo `catalogSha256` da única saída Snapshot no diário privado P1 foi `b88b7cf1264a755c0d749abadc128926a246eaff2572dd1ef6fe80d2721f6215`. A leitura local extraiu somente esse campo do arquivo privado e exigiu exatamente uma ocorrência com 64 dígitos hexadecimais; não imprimiu nem copiou stdout bruto, schema, linhas, banco ou PII. Não houve chamada AWS nem abertura do SQLite real ou de staging.

## Método reproduzível

`scripts/diagnostic_sqlite_snapshot.py` consulta `SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name,tbl_name` na cópia selada. Para cada um dos quatro valores de cada linha, alimenta SHA-256 com `N` para `NULL` ou `T` para texto, oito bytes big-endian do comprimento UTF-8, seguidos dos bytes UTF-8. O utilitário local [compare-p1-catalog-local.mjs](../../scripts/compare-p1-catalog-local.mjs) replica esse algoritmo em SQLite `:memory:` usando somente a fixture versionada e o SQL da migration 0001. Com Node `v26.14.0` e SQLite `3.54.1`:

```sh
node scripts/compare-p1-catalog-local.mjs b88b7cf1264a755c0d749abadc128926a246eaff2572dd1ef6fe80d2721f6215
```

| Candidato local | Objetos de `sqlite_schema` | SHA-256 | Igual ao P1 |
| --- | ---: | --- | --- |
| `tests/fixtures/legacy-v0.sql` | 27 | `b88b7cf1264a755c0d749abadc128926a246eaff2572dd1ef6fe80d2721f6215` | sim |
| `server/migrations/0001-current-schema.mjs` | 27 | `7fbd77a3cc8eebbe0489ce00f900bb4e6d91c8108dc2d1bc9a24998061759307` | não |

O digest inclui a grafia exata do SQL armazenado pelo SQLite, inclusive espaços e `IF NOT EXISTS`. O match sustenta que o catálogo observado no snapshot P1 tem os mesmos bytes de catálogo da fixture V0 sob esse algoritmo. A fixture possui `INSERT`s sintéticos, mas o algoritmo **não lê dados de linhas**. Não inferimos conteúdo, quantidade de linhas, integridade semântica, estado atual, ausência de escritores, continuidade/ABA, origem dos dados, correspondência com a instância em outro instante, autoridade para migrar nem prontidão para agendar/enviar. A diferença do SQL da migration 0001 tampouco prova incompatibilidade funcional: o hash é sensível à grafia.

Como houve correspondência, não há justificativa para um novo diagnóstico P1b de catálogo neste recorte. A migração da fonte real continua exigindo gates e autorização próprios. Esta comparação é evidência de catálogo, não elegibilidade operacional (`migrationSourceEligible:false`).

**Revisões independentes:** @architect deu GO somente para integrar a evidência documental de catálogo. @qa reproduziu o digest V0 em Node e em uma implementação Python independente, confirmou o algoritmo da captura, o mismatch de 0001 e a ausência de dados reais ou PII nos três arquivos; PASS para a comparação local. Por escopo, @qa não abriu o diário P1: a proveniência do digest informado vem do registro P1, não desta segunda revisão. O CLI apresenta `matchesExpected` explicitamente e não usa o status de saída como gate de correspondência.
