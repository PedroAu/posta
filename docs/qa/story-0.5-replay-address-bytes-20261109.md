# Replay de descadastro — comparação exata do endereço

Foi reproduzida em fixture uma ambiguidade na leitura do endereço histórico do job: o driver SQLite retornava apenas a parte anterior a NUL e o replay aplicava o descadastro mesmo quando os bytes armazenados tinham um sufixo. A fixture permite alterar diretamente o job; no schema gerenciado, triggers de vínculo impedem a alteração normal de identidade, e não foi demonstrada exploração HTTP ou ocorrência em produção.

O replay agora compara os bytes completos do endereço histórico e do endereço atual com a referência autenticada, exige valores SQLite `TEXT` e rejeita NUL ou texto que não faça round-trip UTF-8. Incompatibilidade segue para quarentena antes de revogar consentimento, gravar supressão ou marcador principal. O executor journalizado recebeu as mesmas consultas na sua lista restrita; sem isso o replay assíncrono falhava fechado.

As fixtures cobrem NUL no job e no contato, UTF-8 inválido, replay journalizado, reinscrição anterior/posterior e falhas de autoridade. Os cinco arquivos dirigidos passaram (144 testes pelo reporter de pontos), lint dirigido e typecheck passaram. A suíte completa `tests/*.test.mjs` no Node 22.23.3 terminou com exit 0; o reporter não exibiu contagem. Não houve acesso ao servidor ou banco operacional. A correção não estabelece identidade de pessoa por endereço, contenção, integridade física do banco, ingresso durável ou prontidão para produção; revisão independente ainda é necessária.

- `server/intake/replay.mjs`: SHA-256 `bdb263ba3d5b6aa6f7eacdda53d71ce6d26a214f65e3c9acf4971fc2f999e2fd`.
- `server/intake/async-commit-executor.mjs`: SHA-256 `8350f040b215895aee0aa5a06087446402f637af674b5f1e1ab14a8f823474e0`.
- `tests/intake-replay.test.mjs`: SHA-256 `78e8132a0ab80d9ce03876b45ce1901e599f8018d6aadfa1dc27f6845a65a44f`.
- `tests/intake-async-replay.test.mjs`: SHA-256 `466ab0671efe008d8c8247ca8c8a834de032036a072e997daced3d7c2841d344`.
