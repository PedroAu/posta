# QA independente — compromisso do spool v2

**Data:** 2026-11-05  
**Resultado:** PASS parcial do enquadramento v2; CONCERNS na validação do ledger do schema.  
**Escopo:** fixtures SQLite, dados e chaves sintéticos, sem AWS ou acesso operacional.

## Rechecagem do compromisso

O código v2 obtém a classe SQLite e os bytes da célula por `typeof` e `CAST(... AS BLOB)`, em vez de reencodar texto decodificado em JavaScript. O domínio do HMAC e o retorno indicam versão 2, mantendo `clean:false`. Os **5 testes dirigidos passaram** tanto no Node 25 como no Node 22.23.3. Eles cobrem os pares UTF-8 inválidos e NUL no início, meio e fim em cada coluna TEXT não limitada por CHECK; campos de estado com CHECK e checksum do ledger são exercitados por recusa. Também exercitam separação TEXT/BLOB, recusa de REAL, ordenação, transação e reabertura.

Este resultado não comprova autoridade externa, exclusão contínua, cobertura de fontes ou comparação segura com checkpoints previamente armazenados. A separação da chave é pré-condição externa. O sort completo antecede a contagem da iteração; `maxRows`/`maxBytes` não demonstram limite de uso de recursos do SQLite antes da primeira linha.

## Novo achado — checksum do schema aceita sufixo NUL

O validador `verifyManagedSpoolSchema` continua lendo `checksum` como string JavaScript. Em Node 22.23.3, após criar o schema válido em SQLite `:memory:`, executei dentro de uma transação:

```sql
UPDATE intake_managed_schema
SET checksum=CAST(CAST(checksum AS BLOB)||X'006576696C' AS TEXT);
```

O checksum persistido passou de **64 para 69 bytes**, terminando em `006576696C`, mas o valor exposto como string JS terminou no NUL. `verifyManagedSpoolSchema(db)` retornou normalmente e `computeSpoolCommitment` também retornou um resultado v2. O HMAC v2 **mudou** e, portanto, capturou a alteração dos bytes; o problema é a validação de schema afirmar que o ledger é válido apesar da divergência.

**Correção recomendada:** conferir `typeof(checksum)='text'` e comparar seus bytes `CAST(checksum AS BLOB)` com os bytes ASCII esperados, exigindo comprimento exato; testar também NUL no início/meio/fim, bytes inválidos, BLOB com conteúdo igual, e variantes `singleton`/`version`. Não converter ou reparar ledger divergente automaticamente. Este cenário usa escrita SQL direta em fixture; não demonstra acesso HTTP ou corrupção operacional.

## Proveniência

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/spool-checkpoint.mjs` | `4bea8e5f42639294e5c775d23ae15f83c7c2e8098f225ce79c491f291b13c083` |
| `server/intake/spool-schema.mjs` | `5221fee55973c3735affa102281f94f293cf39fff9258a97b6662af0b894b6e4` |
| `tests/intake-spool-checkpoint.test.mjs` | `53c2c99ed238e4480f4dbd5194c2f3ad977460f30319b00b657a3d39eb967a8f` |
