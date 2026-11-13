# Replay SNS — endereço histórico com bytes ocultos

Uma fixture reproduziu o mesmo truncamento em NUL identificado no replay de descadastro: um endereço histórico de job contendo bytes adicionais era lido truncado e correlacionado a uma reclamação sintética, que era aplicada. A fixture permite escrita direta no banco; não foi demonstrada alteração por HTTP, ocorrência no servidor ou bypass dos controles de integridade operacionais.

Uma segunda fixture demonstrou o truncamento também no tenant: um job com tenant `t` seguido de NUL e bytes adicionais era interpretado como tenant `t`. O ID do job estava sujeito à mesma forma de leitura. O replay SNS passou a ler os bytes completos do ID, tenant e endereço de cada job candidato, exigindo `TEXT`, UTF-8 válido, tamanho limitado e ausência de NUL antes da correlação. Um candidato inválido leva a intenção à quarentena antes de feedback, supressão ou marcador principal. O executor journalizado foi atualizado para permitir apenas a nova consulta. Foram exercitados NUL, UTF-8 inválido, endereço com caixa diferente, replay assíncrono e cenários anteriores de eventos: os cinco arquivos dirigidos passaram 145 testes pelo reporter de pontos. A suíte completa `tests/*.test.mjs` no Node 22.23.3 terminou com exit 0; o reporter não exibiu contagem. Lint dirigido e typecheck passaram.

Os testes usam dados e autoridade sintéticos. Não comprovam ingestão durável, verificação SNS real, integridade física dos bancos ou fencing, nem autorizam produção. As mudanças no executor alteram seu hash em relação aos relatórios anteriores; a revisão independente permanece necessária.

- `server/intake/sns-replay.mjs`: SHA-256 `1d3971bb0b59e21f672cad3f61e4b8305deba4cc2ef7327169f0565f9cdd3ea3`.
- `server/intake/async-commit-executor.mjs`: SHA-256 `2f00c5583564352354bdbe029ea7165985bc45a3e2d587b0730c549aff194465`.
- `tests/intake-sns-replay.test.mjs`: SHA-256 `1d8f9a00b2fa739661ebb8cda00a9947c9ae561c7d52d4bcbc3ad005d6630ddb`.
- `tests/intake-async-replay.test.mjs`: SHA-256 `650205b5f7ebe246daacc7d4330ae220435eff7c24aed1217d93bb373af73ec2`.
