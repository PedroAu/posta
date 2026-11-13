# Story 0.5 — Rechecagem independente de retry em quarentena

- **Data:** 2026-11-05
- **Resultado:** PASS parcial para o achado específico de [retry em quarentena](story-0.5-quarantine-retry-review-20261105.md); não constitui gate da story nem autorização operacional.
- **Escopo:** SQLite em memória e diretórios temporários, chaves, autoridade e lock sintéticos. Nenhuma rede, base operacional ou provedor real foi acessado.

## Verificações

O código examinado lê o estado sob o callback de lock de identidade e recusa estados que não sejam `pending` ou `applied` antes de confirmar duplicata. O teste da implementação exercita persistência, replay que coloca em quarentena por job ausente, repetição idêntica e divergente, reabertura por outra conexão, e duplicatas antes e depois do replay aplicado. Também verifica ausência de supressão para o caso em quarentena.

Executei uma verificação independente em SQLite em memória: para cada estado `pending` e `applied`, digest igual retornou duplicata, digest diferente gerou conflito e o retry seguinte foi bloqueado; para `quarantine`, tanto digest igual como diferente foram bloqueados. `clean` permaneceu falso. A execução teve nove asserções, exit 0, com lock fake.

`node --test tests/intake-recovery-barrier.test.mjs tests/intake-spool-store.test.mjs tests/intake-envelope.test.mjs tests/intake-replay.test.mjs` terminou **59/59, exit 0, sem skips**.

## Limites

As duas ordens exercitadas nos testes são sequenciais; o lock é um callback sintético. Não houve prova de exclusão entre processos, reabertura após falha física, contenção de acesso SQLite direto ou sincronização com um lock operacional. Uma mudança feita por escritor que não respeita o mesmo lock pode ocorrer depois da leitura do estado: a correção depende da composição e fencing exigidos pelas ADRs. Não existe receptor HTTP neste escopo, e `duplicate` não prova ACK, cobertura, integridade global ou prontidão para produção. Permanecem necessários autoridade independente, checkpoint, composição obrigatória e revisão da Story 0.5.

## Hashes

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/spool-store.mjs` | `6f11f951e1cdb050da67c24244850d2072718406623bf3892d71b85dce615ba1` |
| `tests/intake-replay.test.mjs` | `d6c6c49f53d4234ef6de619fb7efaa8a97595d29961e572ee09f5f4901ff943c` |
