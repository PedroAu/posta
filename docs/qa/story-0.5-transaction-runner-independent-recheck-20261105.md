# Story 0.5 — rechecagem da propriedade transacional

**Data:** 05/11/2026  
**Resultado:** PASS parcial para o rollback de transação alheia apontado no [parecer anterior](story-0.5-transaction-runner-independent-20261105.md). Não é gate da story ou autorização operacional.

O spool e o replay não executam mais `ROLLBACK` nos catches externos das operações delegadas. Em reprodução independente com `:memory:`, uma transação preexistente contendo uma linha permaneceu aberta e com a linha após `persist` falhar com `spool transaction unavailable`. Também iniciei uma transação e inserção no callback sintético do lock, após a entrada de `persist`: a operação falhou com `spool requires reconciliation`, mas a transação do callback permaneceu aberta e com a linha. O teste novo do projeto exerce a mesma propriedade para ambas as conexões de replay, inclusive transação aberta no callback do lock e retry após rollback controlado.

O teste novo do runner força falha no `BEGIN` sem executar a operação e verifica que não se chama `ROLLBACK`. Os testes do guard exercitam perda de fence antes do commit, com rollback, e depois do commit, com erro e efeito já persistido: não se afirma que o segundo caso foi desfeito. São fakes locais; não comprovam a janela entre a verificação e o commit nem fencing externo.

`node --test tests/intake-{envelope,spool-store,replay,recovery-barrier,transaction-guard}.test.mjs`: **65/65, exit 0, sem skips**. O runner injetado continua parte da composição confiável e as primitivas ainda podem ser chamadas diretamente ou sem esse runner. A inicialização de schema e a barreira possuem escritas próprias não cobertas pela instrumentação, que permanece parcial. Não se comprova exclusão de outros processos, integridade global, recuperação física, autoridade, receptor, ACK ou cutover.

## SHA-256 dos bytes revisados

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/transaction-runner.mjs` | `4e17942323da5c60ed66686314749da8e68b98fd72685e438c59042a5956cc33` |
| `server/intake/transaction-guard.mjs` | `659f3a02aa6f536a819386aa22f63701ef0ebe9f3c69cd4620beab3c485a81eb` |
| `server/intake/envelope.mjs` | `15a44614917c086c7816785f2b12bfaec4985271c144f143b4daec53381ec535` |
| `server/intake/spool-store.mjs` | `b55772d4a4ed893124effa71a3e7e932763a051a6b04d02757a97741bfd9bbcf` |
| `server/intake/replay.mjs` | `0cebef6ced703abbaad7f382ea78ed5fb5cf42668388b08ded840d8f87f804f0` |
| `tests/intake-transaction-guard.test.mjs` | `27dd3cbfd84c7e01d34508b5facaa9e626da3e41fe387026d1ee7755e8756817` |
| `tests/intake-replay.test.mjs` | `3a12192731759e3a7e881e508c69c4edaf0c21e9077fbda1c8a721a4458b63cb` |
