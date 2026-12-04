# Gates da integração local — 04/12/2026

**Base:** `main` `7407304`; **HEAD avaliado:** `a662b2e`, branch `codex/posta-final-local-integration-20261203`. Inclui candidato P1 diagnóstico, recorte 3 sintético da continuidade, correção de capacidade do ledger, prévia UTC da intenção de agenda e estabilização de duas fixtures de teste. A worktree estava limpa durante o parecer QA.

## Verificações

| Gate | Resultado observado | Evidência local |
| --- | --- | --- |
| `npm test` com Node `v26.14.0` | **2.263 testes; 2.169 PASS, zero falhas, 94 skips**; exit 0 | `/tmp/posta-final-npm-20261204-sequential.log`, SHA-256 `71c6772d03186499ff1141a93ef8dce2f99d40e5a4d06ba2da394aeb1b34e48d` |
| `npm run test:python` com Python `3.14.6` | **793 testes; zero falhas, 93 skips**; exit 0 | `/tmp/posta-final-python-full-sequential.log`, SHA-256 `76a06f0d29a6d2d30b27608c6dc393ad92bc83838cfc16e108580c1c39055fb7` |
| `npm run lint`, `npm run typecheck`, `npm run build`, `npm run validate:port-denylist` | exit 0 separadamente | `/tmp/posta-final-{lint,typecheck,build,port}-20261204.log` |
| `python3 scripts/build-source-p1-package.py` em modo check | exit 0; gerador e manifesto sem deriva | `infra/aws/candidates/source-p1/manifest.json` |
| E2E `node tests/schedule-ui.e2e.mjs` no HEAD | exit 0; UTC/revisão, duplicata, cancelamento, invalidação e acessibilidade; **zero jobs** | `/tmp/posta-qa-final-schedule-ui-20261204.log`, SHA-256 `aa841fbed98c80e62842d508740fe89b395a961f767d75cf42c9638e41c363a1` |
| `git diff --check 7407304..a662b2e` | exit 0 | revisão local |

O Python integral foi executado no commit pai `c756a07`; o commit posterior `a662b2e` alterou somente fixtures Node e documentação. No worktree isolado, o P1 sintético em Python 3.9.25/SQLite 3.40.0 passou 3×28 casos e QA independente conferiu 11 hashes de arquivo mais quatro fontes; o teste mTLS/clock corrigido teve re-QA independente 48/48 PASS. A correção de grupo `wheel` → `staff` em `tests/` foi metadado local da worktree para os testes que exigem `st_gid == egid`, sem diff de código.

**Parecer @qa:** PASS para **integração local** deste HEAD. O E2E usa SQLite em memória/loopback e não chama provedor. O P1 real, custódia da testemunha, autoridade/contenção no host, ingressos duráveis com ACK, AC9, implantação, agendamento executável e envio real permanecem **NO-GO**. Stories 1.1.1 `Ready`, 1.2 e 1.5 `Draft`; CodeRabbit do HEAD e gate de pre-push ainda pendentes. Este relatório não autoriza AWS, push, envio nem promoção de story.
