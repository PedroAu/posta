# Checkpoint local — ponte V5 e diagnóstico FD7 de agenda

**Branch:** `codex/posta-final-local-integration-20261203`. **Base conferida:** `050872f`, 04/12/2026. Integração local em worktree isolada; checkout principal e remoto não alterados. Nenhuma chamada AWS, SES, deploy ou mensagem externa ocorreu neste checkpoint.

## Escopo integrado

- Story 0.2.1: `AuthenticatedStartingOwner` permanece primitiva **não selecionada**; não há loader/manifest V5, prova positiva do launcher Python ou demonstração dos cinco processos. GO QA apenas para integração local de `1b8ece3`/`979e3c9`.
- Story 1.2.2: diagnóstico FD7 de fixture multiprocesso `7cce820`/`fca3d7a`, com 80 eventos por rodada 3/129 na revisão QA. `404`/`503` são `ingress-absent`; heads são observações. A nota arquitetural `050872f` delimita o próximo recorte AC2.
- Story mãe 1.2 continua `Draft`; AC2–6 e AC9 não foram aceitos. A fixture fechada registra `externalMessagesSent=0` e `ac9Accepted:false`, sem medir o provedor.

## Gates na árvore conjunta

| Verificação | Resultado | Evidência |
| --- | --- | --- |
| `npm run lint` | exit 0, seis infos existentes | saída da execução local |
| `npm run typecheck` | exit 0 | saída da execução local |
| `npm run build` | exit 0 | saída da execução local |
| `npm test` | 2.356 testes; 2.210 PASS, 146 skips, zero falhas | `/private/tmp/posta-integrated-npm-test-20261204.log`, SHA-256 `ae8d2d481c0c6d969e1168708156e4ece2c13bed5df7541b443dc4f6b429b9b7` |
| `TMPDIR=/Users/pedroaugusto/t npm run test:python` | 910 testes; 153 skips, zero falhas | `/private/tmp/posta-integrated-python-test-20261204.log`, SHA-256 `ea0a0f4a494b68de3884286bbb24a6b1f8292826de3afd96d36cfc1f4d6a7a07` |
| Linux `tests.schedule_separated_socket_test` | 1/1 PASS em Docker `node:22.23.5-bookworm`, sem rede | execução integrada com `node_modules` montado somente leitura |
| Linux rodada 3 + oráculo QA | 80 eventos, 20 sequências completas, campos estritos, ingressos ausentes classificados; PASS | `/private/tmp/posta-integrated-fd7-3-20261204.json`, SHA-256 `6715f00ebac2d17f3ec6d3e4ea47055c3042db789783184a2a8b6d83df89fbda` |

O primeiro comando Docker sem montagem explícita de `node_modules` falhou por resolução de `express`/`zod` dentro do container. Com a montagem somente leitura, o mesmo teste passou. A revisão QA executou também as rodadas 3 e 129 sobre os bytes do commit do diagnóstico; a integração acrescentou somente a nota arquitetural após esse commit.

## Limites para a release

O callback atual pode perder eventos de diagnóstico silenciosamente e ainda faltam fases internas `initial`, `batch`, `publish`, readset/catálogo e `observeHead`. Não há negativos completos de autoridade ou confirmação perdida, nem ingressos duráveis implementados. O traço altera o custo do ensaio e não serve como baseline de responsividade. A ponte V5 não autentica uma release selecionada. Portanto este checkpoint não autoriza scheduler produtivo, migração P1, AWS/SES, ACK, grant ou envio.

## File List

- `docs/qa/local-integration-v5-owner-schedule-fd7-20261204.md`
- `docs/stories/0.2.1.story.md`
- `docs/stories/1.2.2.story.md`
