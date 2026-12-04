# Story 1.1.1 — recorte 6a, recuperação multiprocessos local

**Data:** 04/12/2026. **Base:** `c181766`. **Ambiente:** worktree isolada `codex/posta-111-multiprocess-reconcile-20261204`, Node `v26.14.0`, SQLite `3.54.1`. O código exercitado é a composição **sintética** em `tests/helpers/`; o runtime produtivo e o contrato wire não foram alterados.

## Cenário e oráculos

O teste cria `ledger.sqlite`, `source.sqlite` e `witness.sqlite` em diretório temporário novo, com chaves e dados de fixture. Bootstrap confirma revisão 2. Um processo standby abre a cabeça `CURRENT` antes da reserva. O owner original reserva um avanço e morre por `SIGKILL` em `after-reserve`, deixando a mesma tentativa `PENDING_ADVANCE`, sem novo efeito na origem. O standby recusa reconciliar a tentativa que surgiu após sua observação inicial: `UNKNOWN`, oito gates falsos, contagem origem 0 e witness 1 (bootstrap).

Um primeiro processo **novo** adquire o árbitro/lock comum, reconcilia a tentativa pendente, grava uma vez o efeito sintético na origem e para no ponto controlado `held-source`, antes do efeito witness. Um segundo processo novo solicita a mesma reconciliação. A instrumentação `signal-lock-contention`, restrita ao helper de teste, emite `lock-contended` somente depois que a aquisição do mesmo lock devolve `Fencing indisponível ou em uso.`. O teste recebe esse sinal antes de matar o primeiro recuperador com `SIGKILL`. Assim verifica uma disputa observada do lock cooperativo, em vez de inferir a espera apenas de um atraso temporal.

Após a morte, o segundo processo reabre/reconcilia a tentativa original e retorna `COMMITTED`. Reabertura fria encontra revisão 4, sem `pendingAttemptId`, com um efeito de avanço na origem e um efeito adicional no witness (contagens finais origem 1, witness 2 incluindo bootstrap). O RESULT preserva `executionFence.mode=recovery`, `predecessorScopeId` igual ao `scopeId` do owner original, e owner/scope iguais aos do segundo recuperador. Nova consulta classifica a mesma tentativa como `EXACT_REPLAY`; todos os oito gates permanecem falsos. O ensaio não emite nova autorização para contornar a tentativa incerta, não concede grant operacional, não faz ACK nem envio.

## Limite da prova

O sinal demonstra que **estes dois processos cooperativos**, usando o mesmo diretório físico de lock no mesmo host, disputaram uma aquisição enquanto o primeiro mantinha a seção crítica. As contagens e o RESULT mostram a recuperação única neste cenário. Isso não prova exclusão contra escritores legados ou não cooperativos, outro host, troca do diretório, processo DO externo ainda em voo, falha de energia ou custódia externa. O ponto de morte controlado fica após origem e antes do witness local; não há operação Workerd em voo. O teste não conecta FD6 produtivo, não remove barreiras e não conclui AC3/6, AC7 nem a Story. A matriz completa de restore/revogação e QA independente seguem pendentes.

## Gates e rastreio

- `node --test tests/spool-key-continuity-composition.test.mjs`: 20/20 PASS, zero falhas/skips.
- `node --test tests/spool-key-continuity-recovery.test.mjs tests/operational-spool-key-continuity.test.mjs tests/cooperative-global-lock.test.mjs tests/experimental-local-serial-arbiter.test.mjs`: 37/37 PASS, zero falhas/skips.
- `npm run lint`, `npm run typecheck` e `npm run build`: exit 0, executados separadamente.
- `npm test`: 2.349 testes, 2.203 PASS, zero falhas, 146 skips; exit 0.
- `git diff --check`: exit 0 após código, Story e relatório.

Logs locais em `/tmp/posta-continuity-slice6a-*-20261204.log`; SHA-256:

| Log | SHA-256 |
| --- | --- |
| `focused` | `70984747dd81e6e60892c39d737b04bb6c01dfa5a5c368496fdc689770df55a3` |
| `regression` | `1f982ebc4e31ad1e2d86c8a9a34adbda512f3d71a5c41afc341764f053d3691d` |
| `lint` | `1f60862e3fd0f3d86281b4b0a4604bc2ef148a2d3e158794133bb75ffb64bd0c` |
| `typecheck` | `809ef3abe4a6d21938a073d6e19ae7a489347937b99131a3ee1ed12ce36dadb5` |
| `build` | `c1049c24ebff4501c6ad27c8c560ace6ab3bde39c5fcfffca65b4a00c37ff248` |
| `npm` | `2900155ed4c4e7d378f198d82f8ff28b486f2db28d0eb1fe65b138a6007d2a62` |

Arquivos executáveis SHA-256: `tests/helpers/synthetic-continuity-ledger.mjs` = `808ab4b64f013fff9a51f752d273fb393e88eb9d90e2b8585a5eaf5e73176779`; `tests/spool-key-continuity-composition.test.mjs` = `126d14e8aa039662a167813ba910678108416353656775385458e099bc1da609`. Os logs são locais e não entram no commit.

### File List deste recorte

- `tests/helpers/synthetic-continuity-ledger.mjs`
- `tests/spool-key-continuity-composition.test.mjs`
- `docs/qa/continuity-pilot-slice6a-20261204.md`
- `docs/stories/1.1.1.story.md`
