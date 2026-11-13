# Story 0.5 — Rechecagem independente do schema gerenciado

- **Data:** 2026-11-05
- **Resultado:** PASS parcial dos cenários reproduzidos no [parecer anterior](story-0.5-managed-schema-independent-20261105.md); não é gate da story ou liberação operacional.
- **Escopo:** conexões SQLite em memória e arquivos temporários sintéticos; sem acesso operacional.

## Resultados

- Em ensaio independente com duas conexões para o mesmo caminho e, em seguida, para caminhos distintos por hardlink, `createRecoveryCoordinator` recusou com `database identity unavailable` **antes** de chamar a barreira ou criar `intake_managed_schema`. Os testes dirigidos também cobrem bancos privados e shared-cache de memória, cuja identidade não pode ser comprovada por `PRAGMA database_list`, e verificam ausência de mutação.
- Um spool não versionado com `intake_future_legacy` foi recusado sem alterar o dado existente. Após criar schema gerenciado válido, índice UNIQUE adicional na tabela de intenções foi recusado. Os testes incluem tabela e view inesperadas, trigger e schema/ledger alterados, TEMP, ATTACH e reabertura.
- `npx --offline --yes node@22.23.3 --test tests/intake-managed-schema.test.mjs tests/intake-recovery-coordinator.test.mjs tests/intake-spool-store.test.mjs tests/intake-envelope.test.mjs`: **47/47, exit 0**, sem skips.

## Limites

As verificações de `stat` por caminho não ligam a identidade ao descritor SQLite nem impedem troca do arquivo depois da checagem; isolamento do host e fencing são pré-condições externas ainda não comprovadas. A abertura da barreira usa schema/ledger próprios, fora do schema aqui revisado. Perda de exclusão **durante** `COMMIT`, EIO físico, autoridade externa, cobertura do spool, ACK e retomada não foram comprovados. A factory continua experimental e não deve ser conectada à operação por este parecer.

## SHA-256

| Arquivo | Hash |
| --- | --- |
| `server/intake/spool-schema.mjs` | `3c07e4eb7da013f8a1e72be08ced05d02f1e0ee2989260dc3b6368ce7ddd81a8` |
| `server/intake/recovery-coordinator.mjs` | `baecfd02e9d147673bcbcd54ddbcd254e2d24b7e464be737a1a7e8f06534001f` |
| `tests/intake-managed-schema.test.mjs` | `9d677a4696f927840130015e6738140972ea24a4f19a62b6abb7c74c6b389823` |

Nenhum código de runtime ou dado operacional foi alterado nesta rechecagem.
