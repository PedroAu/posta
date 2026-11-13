# Replay de descadastro — identidade histórica completa

Uma fixture reproduziu que o driver SQLite truncava um identificador de contato histórico em NUL. Ao alterar diretamente o job, o vínculo e a época sintéticos para `c` seguido de NUL e outros bytes, a leitura apresentava `c` e o replay aplicava o pedido ao contato `c`. A fixture contorna as triggers do schema gerenciado; não foi demonstrada exploração por HTTP ou ocorrência no banco operacional.

O replay passou a comparar os bytes completos do contato histórico com a referência autenticada, exigindo `TEXT`, round-trip UTF-8 e ausência de NUL; divergência leva a intenção à quarentena antes de revogar ou gravar efeitos. A consulta correspondente na lista restrita do executor journalizado foi atualizada. Os testes cobrem o caso síncrono e journalizado, além dos casos anteriores de endereço e eventos: 166 testes dirigidos passaram no Node 22.23.3, assim como lint dirigido e typecheck. A suíte completa `tests/*.test.mjs` terminou com exit 0; o reporter de pontos não informou contagem.

As fixtures não provam integridade física, identidade da pessoa, autoridade externa, fencing ou cobertura de pedidos. O bootstrap de produção continua fechado e a revisão independente é necessária. Os hashes anteriores do executor e do replay nos relatórios históricos não representam estes bytes.

- `server/intake/replay.mjs`: SHA-256 `e47d83186c077de17b7d54a86dc7a87baf6644834759501d24c14d5864356f73`.
- `server/intake/async-commit-executor.mjs`: SHA-256 `7203c7d4dcea7793257978466aa4ed750ef7e51fd417035472e6bf271acabfd0`.
- `tests/intake-replay.test.mjs`: SHA-256 `a95042b72e57dc80bf7197929601061708b9b873acb78c9b288410fba05a058f`.
- `tests/intake-async-replay.test.mjs`: SHA-256 `32f9cee5f20ef83d9785c8801dad0aad1f9d74fad56a5a67e3ca8cb9e8645630`.
