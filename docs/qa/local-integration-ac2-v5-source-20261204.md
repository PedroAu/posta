# Checkpoint local — diagnóstico AC2 e grafo de fontes V5

**Base integrada:** `4571e04`, branch `codex/posta-final-local-integration-20261203`, 04/12/2026. O checkout principal e o remoto não foram alterados. Este checkpoint não fez AWS API, SSM, SES, deploy, ACK, `DeleteMessage` ou envio.

## Mudanças e revisão

- Story 1.2.2: o loader de **fixture** pinou o SHA-256 integral de dois módulos lidos sem modificá-los em disco e registrou `selection-read`, `observeHead`, readset/catálogo/materialização e preparo/execução por `step`. Perda do callback/IPC FD7 invalida o ensaio sem replay. @architect deu GO local; @data-engineer deu GO local condicionado ao novo oráculo; @qa acrescentou e passou o oráculo de relações entre fases, head e digest. AC2 permanece parcial; AC9 e a mãe 1.2 seguem abertos.
- Story 0.2.1: fixture Linux de sete fontes, incluindo filho descartável, usa manifesto gerado por ela mesma, FDs pinados e negativos de owner, mode, nlink, symlink, fonte, processo e âncora. @architect/@qa deram GO somente local. `candidateV5:false` e `selectionAllowed:false`; não há trust anchor externo, launcher Python Posta positivo ou cinco processos.

## Gates conjuntos

| Gate | Resultado | SHA-256 do log/artefato local |
| --- | --- | --- |
| `npm run lint` | exit 0, seis infos existentes | `25e49bd70cc0cc20e2f1c20664720545efbae28bb1f08cd7cf9edb2559894684` |
| `npm run typecheck` | exit 0 | `809ef3abe4a6d21938a073d6e19ae7a489347937b99131a3ee1ed12ce36dadb5` |
| `npm run build` | exit 0 | `808c106d4b26a8a86956596dc4b814837593667892cada947baf11b45b9985cf` |
| `npm test` | 2.356 testes; 2.210 PASS, 146 skips, zero falhas | `7da71f3f054ea3688f085e7871deb12e88462e28ed80083d2f9fc33ba6d91f6c` |
| `TMPDIR=/Users/pedroaugusto/t npm run test:python` | 918 testes; 161 skips, zero falhas | `d233ea70775cf9dec1a4d70b004cb16c3b229959d65c1232ba32babc8eacaff6` |
| Linux AC2 dirigido | 3/3 PASS em Docker sem rede | resultado observado na árvore integrada |
| Linux AC2, 129 contatos | 80 eventos FD7/20 sequências; 78 marcas internas nesta rodada; os dois oráculos PASS; `ac9Accepted:false` | `0a6088bad2db3ba2a80121ccf0a0e068f338eeef9466450ee1b52bb26f82a131` |
| Linux V5 fixture e QA | fixture PASS; 6/6 contraprovas PASS em Docker sem rede | resultado observado na árvore integrada |

Os cinco logs gerais estão em `/private/tmp/posta-final-{lint,typecheck,build,npm-test,python-test}-20261204.log`. O JSON AC2 está em `/private/tmp/posta-integrated-ac2-129-20261204.json`. O teste QA exige relações entre fases e commits; a contagem total de marcas pode variar com o interleaving das sondas. Os tempos medidos incluem custo do loader/IPC e não são baseline de responsividade.

## Próximos gates

Faltam head/prova de cada leitura de materialização, negativos de autoridade e resposta perdida, revalidação de elegibilidade, invisibilidade de staged e marker único, ingressos duráveis e AC9. V5 precisa de âncora externa confiada, launcher real, bootstrap/handoff original e cinco processos sob systemd. P1 real continua sem elegibilidade de migração; implantação e envio exigem gates próprios. Este checkpoint não altera o estado de produção.

## File List

- `docs/qa/local-integration-ac2-v5-source-20261204.md`
- `docs/estado-do-projeto.md`
- `docs/stories/0.2.1.story.md`
- `docs/stories/1.2.2.story.md`
