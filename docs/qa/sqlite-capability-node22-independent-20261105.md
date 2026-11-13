# QA independente — capacidade transacional e Node 22

- **Data:** 2026-11-05.
- **Resultado:** PASS parcial para os caminhos examinados; não é gate operacional, de imagem Docker ou de fencing.
- **Escopo:** binários macOS obtidos do cache npm com `npx --offline`, fixtures SQLite descartáveis e subprocessos locais; nenhum dado operacional ou serviço externo.

## Versões e comportamento

| Runtime | Evidência |
| --- | --- |
| Node 22.13.0 | `DatabaseSync.isTransaction` é `undefined`. `createNonceAllocator`, `createRecoveryBarrier`, `createTransactionGuard.commit`, `createStoreFromValidatedConnection`, `createSpoolStore` e `createUnsubscribeReplay` recusaram conexões sintéticas antes de criar tabelas; o schema de ambas as conexões continuou vazio. Os construtores de spool/replay receberam os demais parâmetros mínimos válidos. |
| Node 22.16.0 | `isTransaction` foi observado como booleano `false`, `true` após `BEGIN` e `false` após `ROLLBACK`. |
| Node 22.23.3 | Mesmo comportamento booleano de transação observado acima. |

Nos dois últimos runtimes, executei os mesmos nove arquivos dirigidos: `sqlite-capability`, `validated-store-bootstrap`, `intake-envelope`, `intake-replay`, `intake-recovery-barrier`, `intake-transaction-guard`, `maintenance-v2`, `operation-runtime-v2` e `synthetic-token-index`. Em cada versão o resultado foi **100/100 testes, exit 0, sem skips**. Os comandos usaram `npx --offline --yes --package=node@<versão> node --test ...`; nenhum pacote foi instalado no projeto ou manifesto modificado.

O `package.json` e a entrada raiz do lockfile declaram `^22.16.0 || >=24.0.0`; essa faixa exclui 22.13 e inclui 22.16 e 22.23.3. A declaração não impede por si só executar um binário incompatível: a recusa efetiva nos caminhos avaliados decorre da verificação de `isTransaction`. A imagem Docker possui digest fixado, mas o daemon não foi usado nesta revisão; não se infere sua versão interna efetiva nem compatibilidade Linux/ARM a partir dos binários macOS.

## IPC sintético

Inspecionei sem alterar `tests/helpers/synthetic-token-index.mjs`: o supervisor usa `fork` com canal IPC e filhos descartáveis, e a rotina de IPC ausente desconecta o canal; o filho recusa quando `process.send` ou `process.connected` estão ausentes e trata desconexão antes da mensagem como falha. Os testes de índice selecionados passaram nas duas versões Node acima, incluindo reinício e IPC malformado/ausente. Esses canais e identidades pertencem apenas à fixture: não comprovam autenticação de peer, isolamento do host, ausência de TOCTOU, durabilidade física ou operação real. A leitura estática não prova que todas as interleavings e erros de entrega IPC sejam cobertos.

## Hashes SHA-256 dos bytes examinados

| Arquivo | Hash |
| --- | --- |
| `package.json` | `9ee565a9b611ac0bb3ea5ea45ba4383057ea87300d7efe36ef87500c7d9e251c` |
| `package-lock.json` | `4981180c9b4a3d3aad9f935f38b010295a989425ee59d24cb9876905a61fb78c` |
| `Dockerfile` | `9776687af373968b1b6af75e5cb0548018f492587622c698ad4b9c71bb086eca` |
| `server/intake/envelope.mjs` | `66d255cf64f1eb4d364ddda03e248a2bc6a92ff8cdac0b22123834c478f39274` |
| `server/intake/replay.mjs` | `764c9069ac392e0e7fa7528fba1f3786bb364895ff788645cbf933e6f14a7987` |
| `server/intake/transaction-guard.mjs` | `5319b84eb08ad42aa01a5d8f9b6a4b13a597467bcaa9aa508b0deed4f991e2eb` |
| `server/intake/recovery-barrier.mjs` | `965da6f1fbbb6cbb3ea1cb75fea071c713840f094e6348edcbb7f8f06e78cb55` |
| `server/db.mjs` | `3ac23417a10854ea8e427f1fef2a1905b862345e0dfff042e66e277946b0d480` |
| `tests/sqlite-capability.test.mjs` | `18363aa68956f1f5496d2373d84412ac79314e0b96a6abe98a36311f0b22bbd6` |
| `tests/helpers/synthetic-token-index.mjs` | `9231a24fdb06f38a8e15670d851284da05cbd1d0443e07f9c18e81f123bb2cc6` |
| `tests/synthetic-token-index.test.mjs` | `125be27dd86be20e6ceb9f8fb435238fa1cfe4c189d4233ec9fa2e2e723ce134` |

Não alterei código de runtime, fixtures persistentes, base real ou ambiente AWS.
