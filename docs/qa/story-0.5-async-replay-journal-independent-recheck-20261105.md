# Rechecagem independente: identidade das bases do replay

Parecer: **passa no escopo testado**. A correção rejeitou os casos ambíguos e de identidade igual antes de iniciar transação ou produzir alterações. Esta rechecagem não certifica prontidão para produção.

Com Node 22.23.3, uma matriz independente exercitou as duas fábricas de replay: memória compartilhada, duas memórias privadas, memória compartilhada contra privada, duas conexões ao mesmo arquivo, hardlink do mesmo arquivo, arquivos distintos e base com ATTACH. Foram 14 verificações aprovadas. Os pares distintos em arquivo foram aceitos; os demais casos foram rejeitados. Foram verificadas ausência de transação aberta e alterações em `total_changes()` e no número de objetos do esquema; callbacks sentinela não foram invocados. A memória compartilhada foi confirmada como efetivamente compartilhada antes do teste. A recusa de memória privada é conservadora: a informação de caminho vazia não permite distinguir esse caso do compartilhado.

Regressões locais: `npx --offline --yes node@22.23.3 --test tests/intake-async-replay.test.mjs tests/intake-main-checkpoint.test.mjs tests/intake-async-commit-executor.test.mjs tests/intake-sns-replay.test.mjs tests/intake-replay.test.mjs` — **47 aprovados, zero falhas**. O teste independente foi executado em `/tmp/posta-replay-alias-qa.mjs`, SHA-256 `0e8d98101cc49630e05a373d4a7870774f32def1678bdebaeb5d465b6529ed40`.

Hashes SHA-256 dos arquivos examinados:

- `server/intake/replay.mjs`: `ff8a24cef14eade4194a18a75ee2a0c62ee4afc61202d5d39a40e4dd1a023f80`
- `server/intake/sns-replay.mjs`: `93cc158a3d79efc7d11551f8c7d117dd2e1a12b2ea12996a97237e6827bd6901`
- `tests/intake-async-replay.test.mjs`: `dc9095e4f6b92e1d73abf6233c4d2da21ac8f77b3eae13c81fe847a713e19fdb`
- `tests/intake-main-checkpoint.test.mjs`: `0d7eac2a7600051a62cb9df4cd0673bc4a926d4af03a9648c81f4768997aa388`
- `tests/intake-async-commit-executor.test.mjs`: `8d52b4fee32094bad90a247fa5be870806ed644dc8f8bab082850eecf48d85d3`
- `tests/intake-sns-replay.test.mjs`: `1164d31aa71fd19453ad3a29798de176f83bb35d802e51f6aea68837a23cf7de`
- `tests/intake-replay.test.mjs`: `600ce25fce04d460ce8ff0468fdfb8968648900967308f1ef51dc58d3867bffa`

Limites: testes sintéticos locais, sem AWS ou tráfego real. A comparação por `stat` de caminho não prova identidade vinculada ao descritor SQLite diante de substituição concorrente de arquivos; não comprova isolamento de processos, fencing, durabilidade em falha física ou operação real do SNS. Os resultados valem para os hashes registrados e devem ser refeitos após alterações.
