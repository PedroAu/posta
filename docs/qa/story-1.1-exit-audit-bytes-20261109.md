# Story 1.1 — diagnóstico de auditoria de saída

Em inspeção local, `inspectOutcome` usava `JSON.parse` sobre texto retornado pelo driver SQLite: campos duplicados poderiam ser aceitos pelo último valor e não havia limite próprio para a auditoria. O diagnóstico não autoriza saída, mas um registro ambíguo não deveria ser apresentado como auditoria observada.

O diagnóstico passou a ler os bytes efetivos do valor `TEXT` como BLOB, limitar a entrada a 16 KiB e usar o parser JSON estrito, que rejeita chaves duplicadas, UTF-8 inválido e bytes extras. Registros inválidos retornam `outcome_unknown`; uma auditoria íntegra correspondente continua retornando `audit_observed`, sempre com `readyToResume: false`. A API de saída continua recusando a operação por falta de autoridade operacional. A verificação não autentica o registro ou o banco e não demonstra isolamento, fencing, cobertura da entrada ou ausência de escritor tardio.

Os testes dirigidos com Node 22.23.3 passaram 20/20, incluindo JSON duplicado, truncado, grande, NUL e UTF-8 inválido, além de tentativa incerta e inspeção autenticada; lint dirigido e typecheck passaram. São fixtures locais, sem alteração de servidor ou banco operacional. A revisão independente anterior permanece vinculada aos hashes históricos, não a esta alteração.

- `server/maintenance-exit-core.mjs`: SHA-256 `23560a26c6d8a349435c77b68071dab74254ca6842749d7fbba01f7862c960ad`.
- `tests/maintenance-exit-closed.test.mjs`: SHA-256 `c27090dc696f0c774470f3e7be297d1cabdefa0c786f08e8257d00e6fe173a5d`.
