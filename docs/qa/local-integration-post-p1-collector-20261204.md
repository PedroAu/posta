# Gates da integração local do coletor pós-P1 — 04/12/2026

**Base:** `main` `7407304`. O coletor entrou por `98397f8` e a correção de privacidade por `d3ce7c2`. O QA independente comparou byte a byte os dois arquivos executáveis, o relatório e o candidato pós-P1 com a worktree do autor; o conflito de cherry-pick em Story 1.2 foi somente documental e conservou `executionReady:false`. As mudanças posteriores até este registro são documentação.

| Gate no ramo integrado | Resultado | Log SHA-256 |
| --- | --- | --- |
| `npm run lint` | exit 0; 927 arquivos, seis informações sem erro | `/tmp/posta-post-p1-integrated-lint-20261204.log` — `a21e55206208ec562d42f2bf6b254724dd95f8e07254c4854f01fe748e07bdc4` |
| `npm run typecheck` | exit 0 | `/tmp/posta-post-p1-integrated-typecheck-20261204.log` — `809ef3abe4a6d21938a073d6e19ae7a489347937b99131a3ee1ed12ce36dadb5` |
| `npm run build` | exit 0 | `/tmp/posta-post-p1-integrated-build-20261204.log` — `f4ad34007864e82ee5e41c450ac44259d1a2b2955e1d617575ca56c9047bc707` |
| `npm run test:python` | 802 testes, zero falhas, 93 skips; exit 0 | `/tmp/posta-post-p1-integrated-python-20261204.log` — `1006350b0a0d1197ad5336b063420419e6a864f4bff2a37fb91ea3fc88eaab30` |
| `npm test` | 2.282 testes, **2.188 PASS**, zero falhas, 94 skips; exit 0 | `/tmp/posta-post-p1-integrated-npm-20261204.log` — `977d97a8e698bc121a9d6778983e6cdd9f950e7544e386cb0964a6032ac9f905` |

O teste dirigido do coletor passou 43/43 após a correção. @architect e @qa deram GO **somente para integração local**: a allowlist exata de unidades impede ecoar um nome systemd arbitrário, `startedAt` inválido não é publicado, e os quatro hashes de coletor/teste/dependências conferem no [relatório do autor](post-p1-host-collector-local-20261204.md). @qa não repetiu a suíte integral; conferiu seus logs e o diff. `git diff --check 7407304..d3ce7c2` passou e a worktree estava limpa na revisão.

O coletor não tem entrypoint remoto, wrapper de erro/timeout, documento/request SSM, políticas IAM ou manifesto fechados. Não foi executado na AWS nem no host real. A amostra `/proc`/Docker/systemd não prova exclusão de escritores, estabilidade do mount, ausência de ABA ou verificação do backup externo; gates runtime seguem indisponíveis. O [candidato pós-P1](post-p1-readonly-inspection-candidate-20261204.md) permanece `executionReady:false`; P2, migração, ACK, agendamento produtivo e envio continuam **NO-GO**.

### File List

- `docs/qa/local-integration-post-p1-collector-20261204.md`
- `docs/stories/1.2.story.md`
- `docs/estado-do-projeto.md`
- `docs/implantacao-posta-producao.md`
