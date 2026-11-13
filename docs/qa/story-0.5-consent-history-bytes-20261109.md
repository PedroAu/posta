# Replay — integridade e limite do histórico de consentimento

Uma fixture demonstrou que uma época ativa modificada para conter bytes adicionais após NUL era lida truncada e considerada idêntica à época do retrato. O replay aplicava o descadastro e revogava o histórico alterado. A fixture modificou diretamente tabelas sintéticas sem as triggers do schema gerenciado; não houve demonstração de exploração HTTP ou ocorrência no servidor.

O replay lê os bytes completos de IDs de época e finalidade, valida tipo, tamanho, UTF-8 e ausência de NUL antes de comparar o histórico; qualquer divergência ou excesso leva à quarentena antes de efeitos. A leitura é limitada a 129 linhas para identificar o excesso em relação ao limite de 128. A captura de referência aplica o mesmo limite antes de carregar o restante do histórico. O executor journalizado recebeu a nova consulta restrita.

As fixtures cobrem a época adulterada em replay síncrono e journalizado, o limite de 128/129 e os cenários de reinscrição. Os seis arquivos dirigidos passaram 172 testes no Node 22.23.3; lint dirigido e typecheck passaram. A suíte completa `tests/*.test.mjs` terminou com exit 0; o reporter de pontos não informou contagem. Nenhum banco operacional foi aberto. Autoridade, integridade física, contenção e entrada durável permanecem não comprovadas; os arquivos alterados exigem revisão independente.

- `server/intake/replay.mjs`: SHA-256 `10ac6c45e7143ed0d899b57f24d47454c1df0241ad534df8e2b4f92d65ae93bb`.
- `server/intake/async-commit-executor.mjs`: SHA-256 `f2648015bf35c59a8e39cc89e2cc9d8c7c56199b7e7b2151d425525e0fecd1c6`.
- `server/intake/token-reference-snapshot.mjs`: SHA-256 `3f366a28892a97a9771991ace3298813d3da872e03c7f9e2546fb569043fd37f`.
- `tests/intake-replay.test.mjs`: SHA-256 `ab03536bb289e9005a775f5a757bf61a6187e1013a860d88fe27022953b0eb73`.
- `tests/intake-async-replay.test.mjs`: SHA-256 `f833ff3712af685788aa241f55a0a8781f7618d423c19bc718f3451222b71a2e`.
- `tests/intake-token-reference-snapshot.test.mjs`: SHA-256 `6c5bc0ef713315f5a701493720f7dff4f91d4cc0cacaafab2fe10c0d5f997e9f`.
