# Integração local — recorte 7 em 04/12/2026

**Branch:** `codex/posta-final-local-integration-20261203`, após `c90e0ff`. A [Story 1.1.2](../stories/1.1.2.story.md) continua Draft/NO-GO, assim como a [Story 0.2.1](../stories/0.2.1.story.md). Nenhuma fonte real, AWS, host, migração, grant spool, ACK, implantação ou envio foi usada neste recorte.

| Commits integrados | Resultado e revisão | Limite |
| --- | --- | --- |
| `df0a945` | Harness V0 sintético, sete testes; @qa e @architect deram GO para integração local. | 53 endereços de fixture, catálogo e hashes estáticos não provam conteúdo, época, autoridade, conversão ou política de credenciais. |
| `849c78d`, `bdcd3f2`, `c90e0ff` | Contrato FD6 V5 fechado, identidade separada por fase e `refuse` qualificado; @qa e @po deram GO documental. | V5, peers, pins, cinco processos, fence e grants ainda não foram implementados/provados. |

## Verificação no checkout combinado

- `node --test tests/legacy-v0-synthetic-harness.test.mjs`: 7/7 aprovados.
- `python3 -m unittest discover -s tests -p 'qa_story_021_fd6_closed_test.py' -q`: 5/5 aprovados no perfil atual; não executa V5.
- `npm run lint`: exit 0, seis informações preexistentes, zero erros.
- `npm run typecheck`: exit 0.
- `npm run build`: exit 0.
- `npm test`: 2.291 testes, 2.196 aprovados, zero falhas, 95 ignorados; exit 0.
- Links dos dois novos documentos, `git diff --check 998746d..c90e0ff` e estado limpo da worktree: conferidos. A suíte Python completa havia passado no [recorte 6](local-integration-slice6-20261204.md) antes destes commits, que não alteram código Python.

O [P1 diagnóstico](source-p1-execution-20261204.md) continua `migrationSourceEligible:false`. A política de sessões/senhas legadas, plano selado e autoridade da fonte V0 seguem sem decisão/prova; o harness não seleciona MAIN. A primeira implementação FD6, quando a Story estiver Ready, ainda deverá recusar todos os begins spool; este contrato não habilita SourceCut, `2xx`, `DeleteMessage` ou envio. A otimização de AC9 do recorte anterior não fechou o critério. A consulta [AWS pós-P1](post-p1-aws-readonly-preflight-package-20261204.md) permanece preparada e não foi executada aqui.

### File List

- `docs/qa/local-integration-slice7-20261204.md`
- `docs/qa/story-1-1-2-v0-harness-20261204.md`
- `docs/estado-do-projeto.md`
