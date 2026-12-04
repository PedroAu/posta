# Story 1.1.2 — oráculo sintético V11 para vínculos de jobs

**Estado:** recorte local e parcial; Story `Draft`, sem conversor, plano selado, seleção ou acesso ao P1 real.

O DDL V0 da fixture não declara FKs de `jobs.contact`, `jobs.campaign` ou `jobs.tenant`. Por isso, `PRAGMA foreign_key_check` pode passar mesmo com referências órfãs ou entre tenants. O contrato candidato por coluna exige que `jobs.campaign/contact` resolvam no mesmo tenant e que `jobs.email` corresponda ao contato. O harness test-only agora conta vínculos ausentes ou divergentes e retorna somente `logical_link_mismatch`, sem expor valores ou modificar linhas.

Quatro mutações descartáveis preservam o catálogo e passam em `foreign_key_check`: contato ausente, campanha ausente, job apontando para outro tenant existente e email divergente. Em cada caso, a classificação é `UNKNOWN`; `migrationSourceEligible`, `ack` e `send` continuam falsos; os bags tipados antes/depois da inspeção são iguais. A fixture íntegra continua `LEGACY_UNANCHORED`, com `operational_policy_pending`.

Este oráculo cobre apenas as relações da amostra de `jobs`. Não comprova integridade de `provider_events`/`provider_id`, supressões, múltiplas campanhas, linhas reais ou equivalência V0→0018. A política para `D`/`H?`, credenciais legadas e o baseline sem predecessor ainda impedem `Ready` e conversão. A evidência do P1 não qualifica fonte de migração.

Reprodução em Node 26.14.0/SQLite 3.54.1: `node --test tests/legacy-v0-synthetic-harness.test.mjs` passou 12/12. `npm run lint`, `npm run typecheck`, `npm run build`, `git diff --check` e `npm test` passaram separadamente; a suíte completa terminou com 2.354 testes, 2.208 PASS, 146 skips e zero falhas. Esses gates comprovam somente o recorte local sintético.
