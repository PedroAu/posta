# Revogação pendente durante recuperação da mesma tentativa

O ensaio da Story 1.1.1 confirmou uma única vez o avanço que já havia sido gravado na origem e no witness, após duas mortes de processo e com a revogação registrada. O ledger passou de `PENDING_ADVANCE` diretamente a `REVOKED` na revisão 5. O acesso histórico retornou `CONFIRMED` em uma observação `TERMINAL`, com os oito controles operacionais fechados. [Story 1.1.1](../stories/1.1.1.story.md) · [Contrato local §4](../architecture/contrato-local-continuidade-witness-story-1.1.1.md)

O recorte 6a já demonstrava a disputa entre duas recuperações de uma tentativa pendente. O 6b demonstrava a recuperação de um comando expirado depois da morte do titular da reserva. A composição preexistente também ensaiava a revogação após a gravação da origem. Este teste cobre a interação entre os três casos quando **origem e witness** já confirmaram seus efeitos e falta confirmar o ledger. [Recorte 6a](continuity-pilot-slice6a-20261204.md) · [Recorte 6b](continuity-pilot-slice6b-expired-recovery-20261204.md)

| Fronteira sintética | Evidência |
| --- | --- |
| Queda em `after-do`, antes da confirmação no ledger | O processo original morreu por `SIGKILL` sem resposta. Outro processo reabriu os três arquivos SQLite e encontrou um efeito de avanço na origem, dois comandos no witness contando o bootstrap e a tentativa original em `PENDING_ADVANCE`. |
| Revogação da cabeça pendente | Um processo separado gravou a diretiva para a cabeça exata. A observação assinada continuou `PENDING`, com a tentativa pendente e ausência de `RESULT`. |
| Comando original expirado e recuperação concorrente | Os dois recuperadores usaram o deslocamento de relógio já existente na fixture. Um manteve o flock em `hold-after-source`. O segundo sinalizou `lock-contended` antes do `SIGKILL` do primeiro. |
| Recuperador sobrevivente confirma, nova leitura verifica | Um `RESULT` para a tentativa original e um registro do comando de revogação. O fence do resultado usa o escopo do sobrevivente e referencia o escopo original. Cabeças e contagens de origem e witness ficaram iguais às observadas antes da revogação. |
| Repetição e observação histórica | O sobrevivente e um novo processo retornaram `EXACT_REPLAY` e `NOT_SUBMITTED`. Uma observação assinada informou `TERMINAL` e `CONFIRMED`. A verificação com a cabeça anterior ao resultado falhou. A nova inspeção preservou o mesmo estado e o total de efeitos. |

O teste cobre parte de AC3 e a interação com AC5 no piloto local. Reutiliza o driver sintético e a configuração privada do ensaio existente. Ledger, origem, witness e o lock cooperativo ficaram no mesmo host, em diretório temporário descartável. O witness do laboratório é SQLite síncrono. Permanecem pendentes o ensaio com Workerd em voo, a contenção de escritores externos e em outros hosts, a custódia independente, a integração de recuperação e o aceite integral de AC3/6. A Story segue em `InProgress`.

## Reprodução

Node 26.14.0 e SQLite 3.54.1. Ensaio novo **1/1**. Regressão dirigida **60/60**, sem skips ou falhas, incluindo o guard de relógio do recorte 6b. Lint dirigido aprovado.

```sh
node --test tests/spool-key-continuity-revocation-recovery.test.mjs
node --test tests/spool-key-continuity-revocation-recovery.test.mjs tests/spool-key-continuity-composition.test.mjs tests/spool-key-continuity-recovery.test.mjs tests/operational-spool-key-continuity.test.mjs tests/cooperative-global-lock.test.mjs tests/experimental-local-serial-arbiter.test.mjs tests/qa-continuity-slice6b-clock-guard.test.mjs
./node_modules/.bin/biome lint tests/spool-key-continuity-revocation-recovery.test.mjs
shasum -a 256 tests/spool-key-continuity-revocation-recovery.test.mjs tests/helpers/synthetic-continuity-composition-process.mjs
```

| Arquivo | SHA-256 |
| --- | --- |
| [Teste novo](../../tests/spool-key-continuity-revocation-recovery.test.mjs) | `d6d1d41aa0ebdfdc3d8bda72aaab814e7d0810e9d3a60f693d43ae81e06c6fba` |
| [Driver existente](../../tests/helpers/synthetic-continuity-composition-process.mjs) | `1204dfd0e5366f61be3d91364003df21f32f6234bc3e319bd61fdc35f9003f10` |
