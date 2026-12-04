# Integração local — seleção efetiva de leitura do descadastro

**Checkpoint:** branch `codex/posta-final-local-integration-20261203`, HEAD `d05a927`, 04/12/2026. O handler operacional `intake.unsubscribe.inspect` no código local seleciona o readset autenticado apenas para target0018; source0017/V1 mantém auditoria integral, outros V2 e falhas retornam 503. Os [pareceres QA](story-1-2-1-effective-selection-qa-review-20261204.md), [arquitetural](story-1-2-1-effective-selection-architecture-review-20261204.md) e [de dados](story-1-2-1-effective-selection-data-review-20261204.md) deram GO para integrar localmente o diff revisado. O título residual de um teste de fixture foi corrigido em `d05a927` e passou 9/9 em Linux.

| Gate na árvore integrada | Resultado | SHA-256 do log local |
| --- | --- | --- |
| `npm run lint` | Exit 0; seis infos, zero erros | `6ee28300ae07b0ce7020359916b98d284fe503118b2ac1ac7999fbf11885fcc0` |
| `npm run typecheck` | Exit 0 | `809ef3abe4a6d21938a073d6e19ae7a489347937b99131a3ee1ed12ce36dadb5` |
| `npm run build` | Exit 0 | `0ca2ddef41f42bf8c45bf091c3548b25960d727c173efcb7bf96e88133b029b7` |
| `npm test` | Exit 0; 2.345 testes, 2.202 PASS, 143 skips, zero falhas | `ca06b46b8cc0b412cb9ae6e735ed07e72693eae34e3b7f4645cb19976843cdf0` |
| Nove arquivos Linux FD7/readset/GET/QA/arquitetura/dados/`queue.result` com `--test-concurrency=1` | Exit 0; 43/43 PASS, zero skips/falhas | `fb3a62d239e1b761b0bf3b86d4343d0a4c12284f69137a4c92d79140a6552838` |
| Ingress fechado Linux FD32/33 | Exit 0; 7 casos, `newReserves:0`, `persistenceConfirmed:false`, `ack:false`, `send:false` | `b34dacf0b54de155c668519a0d2f2af23f74d56c4e5a34abe6da8465a8f42aaa` |
| Cliente certificado SNS/TLS Linux FD33 | Exit 0; 7 modos, `ack:false`, `send:false` | `98db9fe8a4b7f0dd6aaa11993be2f7f90f7ba2f338181c685e2334ac6c2d5bfa` |
| `TMPDIR=/Users/pedroaugusto/t npm run test:python` | Exit 0; 869 testes, 116 skips, zero falhas, executado após a última mudança Python e antes desta seleção JS | `2328f9d3c97e3ad8aed0e026fb277eaf5d4355791952dad3b2610a9c37eb365f` |
| `git diff --check 9e3aa80..d05a927` | Exit 0 | Sem erro de whitespace |

Os logs estão em `/tmp/posta-integration-selection-{lint,typecheck,build,npm,linux-serial,ingress-linux,sns-linux}-20261204.log` e `/tmp/posta-integration-watch-python-20261204.log`. A primeira tentativa dos nove arquivos Linux, executada em paralelo com a suíte npm e sem limite de concorrência dos arquivos, passou pelos 38 casos impressos e ficou sem avanço no processo `queue-result-operational-0018.test.mjs`; foi interrompida, exit 1, e **não conta como gate aprovado**. Esse arquivo passou 5/5 isolado. Depois do término do npm, a execução serial dos nove arquivos passou 43/43. A causa da falta de progresso na primeira tentativa não foi estabelecida.

**Limites:** AC3 tem evidência técnica local, mas ainda requer decisão consolidada de lifecycle. AC5 não tem prova 128+1 pelo FD7 efetivo: o teste histórico de 129 usa gateway manual com trigger temporariamente removida e contexto já fechado; QA/dados mantêm o aceite formal bloqueado. AC9 da Story 1.2 segue aberto por baseline/responsividade e demais readsets. O GET só retorna `{found:boolean}` ou 503; o diagnóstico de ingresso continua 503/`ack:false`, sem persistência, exclusão ou envio. Não houve AWS, SQLite do host, push, deploy, campanha ou agendamento real neste checkpoint. A [Story 1.2.1](../stories/1.2.1.story.md) permanece limitada à implementação local e a mãe 1.2 permanece `Draft`.

## File List

- `docs/qa/local-integration-effective-unsubscribe-20261204.md`
- `docs/stories/1.2.1.story.md`
- `docs/estado-do-projeto.md`
