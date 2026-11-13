# Story 0.5 — QA independente da composição de recuperação

- **Data:** 2026-11-05
- **Resultado:** FAIL parcial para revalidação do fence nas fronteiras dos commits; não é gate de produção.
- **Escopo:** SQLite em diretório temporário, dados e lock/fence sintéticos, sem rede externa ou dados operacionais.

## Achado HIGH — perda detectável antes do commit não impede efeito

Na composição, `within` verifica `assertFence` antes e depois da operação, mas o callback passado a `withReplayAttempt` não fornece essa verificação ao `transactionRunner`. Esse runner é opcional; sem ele, `runIntakeTransaction` executa `BEGIN IMMEDIATE`, operação e `COMMIT` sem consultar o fence. O replay de descadastro usa o mesmo padrão de runner, assim como as transações de quarentena e marcação de aplicado; a reprodução concreta abaixo foi feita no replay SNS.

Em cópia temporária do teste de composição, persisti uma intenção SNS de complaint e interceptei apenas `mainDb.exec('COMMIT')` para mudar o fence fake para inválido imediatamente antes de encaminhar o commit real. `coordinator.replay(id)` rejeitou após a operação, mas o banco principal continha **1 supressão e 1 marcador de replay**. O teste retornou exit 0 ao confirmar esses efeitos; o arquivo temporário foi removido. Não houve ACK HTTP ou envio.

A rejeição posterior não desfaz um commit. O resultado demonstra ausência de revalidação mesmo quando a perda já é observável antes do commit; não prova exploração por HTTP, efeito em produção ou que verificações pontuais possam cercar a janela entre a última verificação e o commit. A exclusão real contínua e a autoridade de host permanecem pré-condições distintas.

**Correção recomendada:** na composição, tornar obrigatório um executor transacional privado e vinculado à capability da tentativa, sem fallback ao runner padrão; verificar a mesma geração e posse dentro de cada transação imediatamente antes do commit e recusar capability ausente, expirada ou incompatível. Cobrir commits do principal (efeito e marcador), spool (quarentena e `applied`) e ingresso (nonce, guards, dedup, conflito e intenção), inclusive falha antes/depois do commit e reabertura. Se o commit já ocorreu, preservar incerteza e nunca alegar rollback. Essas verificações não substituem prova de exclusão irrevogável durante cada commit.

## Outros resultados e limites

- `node --test tests/intake-recovery-coordinator.test.mjs tests/intake-sns-replay.test.mjs tests/intake-replay.test.mjs tests/intake-recovery-barrier.test.mjs`: **42/42**, exit 0, sem skips.
- Os testes existentes cobrem rechecagem do plaintext após verificação SNS assíncrona, retenção/repetição de callback de tentativa, quarentena e retry entre commits. A matriz não comprova exclusão entre processos, durabilidade física nem política de certificados históricos.
- `clean` e `httpAcknowledgementPermitted` continuam falsos; a composição não está conectada ao receptor operacional. Um lock ou verificador fake não demonstra autoridade de host.

## SHA-256 dos arquivos inspecionados

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/recovery-coordinator.mjs` | `04b927c6c5e3be304d3ebe0a618d8bd8061206e97af28790fb8b5e3fe06436fb` |
| `server/intake/sns-replay.mjs` | `dd85b3e135c68e6b2fadfb8d34dfae50e08598d81dffcedb27275d8d505d8c0c` |
| `server/intake/replay.mjs` | `764c9069ac392e0e7fa7528fba1f3786bb364895ff788645cbf933e6f14a7987` |
| `server/intake/transaction-runner.mjs` | `4e17942323da5c60ed66686314749da8e68b98fd72685e438c59042a5956cc33` |
| `tests/intake-recovery-coordinator.test.mjs` | `d1745c74cefae10b93eaf82301c705aaa5ab8cb605ba317a0fc4f8d05f30fe76` |

Não houve alteração de runtime, banco operacional, configuração, rede externa, deploy ou envio.
