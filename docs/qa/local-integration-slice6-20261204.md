# Integração local — recorte 6 em 04/12/2026

**Base final:** `82f5e4c` na worktree isolada `codex/posta-final-local-integration-20261203`. Nenhum deploy, AWS, consulta ao host, migração real, ACK, envio ou push fez parte deste recorte. O checkout principal permaneceu separado.

| Commit integrado | Conteúdo | Revisão e limite |
| --- | --- | --- |
| `95881ac` | Cinco negativos e matriz QA da Story 0.2.1. | @architect e @po deram GO para integrar; os testes exercitam mocks do perfil main V4/codec, sem perfil spool operacional. |
| `6462229` | Mapa candidato FD29–31 e fixture Linux de topologia/colisão. | @qa e @po deram GO para manter a integração; o launcher, RoleProfileV2 e ReleaseVerifier V2 atuais recusam esses slots/helpers. Probes não são peers ou release spool. |
| `82f5e4c` | Reutilização de hashes vazios apenas dentro de cada reconstrução síncrona e ensaio AC9. | @architect e @qa deram GO para integração local; uma rodada por versão com 129 contatos não prova ganho estável. AC9 permanece aberto. |

## Gates no checkout integrado

- `npm run lint`: exit 0, seis informações preexistentes, zero erros.
- `npm run typecheck`: exit 0.
- `npm run build`: exit 0.
- `npm test`: 2.284 testes, 2.189 aprovados, zero falhas, 95 ignorados; exit 0.
- `npm run test:python`: 816 testes, zero falhas, 93 ignorados; exit 0.
- `node --test tests/main-v2-empty-rebuild-regression.test.mjs`: 1/1 aprovado.
- `python3 -m unittest discover -s tests -p 'qa_story_021_fd6_closed_test.py' -q`: 5/5 aprovados.
- Fixture `tests/linux/run-spool-fd-map-candidate.py` em Docker Linux `posta-systemd-fixture:20261202`, `--network none`, montagem somente leitura: exit 0; `grant/authority/witness/fence/ack/send=false`.
- `git diff --check 80ebf9e..82f5e4c`: sem erro; worktree limpa após os commits.

As Stories [0.2.1](../stories/0.2.1.story.md), [0.2](../stories/0.2.story.md), [1.1.2](../stories/1.1.2.story.md) e [1.2](../stories/1.2.story.md) continuam Draft/NO-GO nos gates aplicáveis. Faltam perfil `main+spool` com cinco processos, peers/pin e procedência dos FDs, autoridade/fence e oráculos de concorrência/recovery; a fonte V0 segue sem autoridade autenticada e sem decisão de credenciais; AC9 ainda não responde com ingressos implementados em topologia representativa. O [preflight AWS pós-P1](post-p1-aws-readonly-preflight-package-20261204.md) permanece preparado, não executado neste recorte. As aprovações P1 anteriores não autorizam P2, cleanup, implantação ou campanha externa.

### File List

- `docs/qa/local-integration-slice6-20261204.md`
- `docs/estado-do-projeto.md`
