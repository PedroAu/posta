# Story 1.2.1 — lifecycle após a prova 128+1 por FD7

**Checkpoint revisado:** `808f773` após o código/prova `80bdb40`, 04/12/2026. A [Story 1.2.1](../stories/1.2.1.story.md) já está `InProgress` por transição @dev; a Story 1.2 mãe permanece `Draft`. Esta é decisão PO de status e sequência de aceite, não parecer QA funcional ou autorização operacional.

## Decisão

| Tema | Estado neste checkpoint |
| --- | --- |
| Handler efetivo | Seleção local do readset `intake.unsubscribe.inspect` permanece no código: target0018 usa a projeção autenticada; source0017/V1 retém auditoria integral; V2 intermediário ou prova inválida recusa 503. Não há deploy desse código. |
| AC3 | Evidência técnica local de duas fases, FD6, fence, latch e reproof permanece. **Sem aceite formal** da Story ou prova de autoridade do host. |
| Vetor 128+1 de AC5 | A lacuna apontada no checkpoint `d05a927` foi **exercitada tecnicamente pelo FD7 selecionado em fixture**. O [teste do autor](story-1-2-1-page129-fd7-local-20261204.md) usa a mesma raiz autenticada: gateway retorna página de 128 e terminal de 1; a instrumentação vê 129 preparações físicas em cada fase (258), e falha injetada no 129º registro retorna 503 antes de `observeHead`. [QA](story-1-2-1-page129-fd7-qa-review-20261204.md) reproduziu 15/15 casos e [dados](story-1-2-1-page129-fd7-data-review-20261204.md) 14/14, ambos com GO **somente para integrar a prova local**. Isso não mede diretamente as chamadas internas de página pelo FD7. A história de 129 cancelamentos foi montada contornando temporariamente uma trigger e não é write admissível do produto; o head remoto é fake da fixture. |
| Aceite de AC5 | **BLOCK.** [Arquitetura](story-1-2-1-page129-architect-review-20261204.md), QA e dados deram GO para integrar a prova local, e os gates da árvore combinada passaram. Nenhum desses pareceres declarou aceite formal do conjunto AC5; a decisão funcional QA sobre equivalência, negativos e checklist completo continua pendente. A prova local não fecha AC5 por si só. |
| AC9 e operação | **BLOCK.** Baseline representativa de responsividade, demais readsets, origem/autoridade e implantação continuam abertos. A mãe 1.2 não muda de `Draft`; sem ingressos duráveis, ACK, `DeleteMessage`, agendamento real ou envio. |
| Status | **Manter `InProgress` local**. @dev já registrou `Ready → InProgress` no Change Log da filha. Não mover para `InReview` ou `Done` enquanto AC5/AC9 e gates necessários ao recorte não forem decididos. |

O [relatório integrado da prova 129](local-integration-page129-fd7-20261204.md) registra lint, typecheck e build PASS; `npm test` 2.346 testes/2.202 PASS/144 skips/zero falhas e a bateria Linux final **15/15 PASS** incluindo a contraprova QA. Os quatro comandos npm começaram no commit do autor, antes do teste QA novo; este é Linux-only e entrou na bateria final de 15. O primeiro Docker sem `node_modules` falhou antes de executar testes; a repetição com dependências montadas passou. Nenhum Python mudou no recorte. O [relatório anterior](local-integration-effective-unsubscribe-20261204.md) pertence a `d05a927`, antes da prova 129; sua tentativa Linux paralela foi interrompida, seguida de 43/43 serial PASS. Nenhum desses tempos é benchmark de AC9.

## Próximo gate

- [x] Transição @dev para `InProgress` registrada; Story mãe `Draft` preservada.
- [x] Prova 128+1 no FD7 selecionado, revisão QA e revisão de dados restritas à fixture local.
- [x] @architect, @qa e @data-engineer revisar independentemente o recorte 129; GO restrito à integração local.
- [x] Integrador registrar os gates da árvore combinada, incluindo 15/15 Linux finais.
- [ ] @qa consolidar a decisão funcional de AC5 sobre equivalência, negativos e checklist completo, mantendo o alcance sintético explícito; @po revalidar lifecycle após esse gate.
- [ ] Tratar AC9 e os gates de produção em trilha separada antes de qualquer agendamento executável ou envio.

**File List:** `docs/qa/story-1-2-1-page129-po-lifecycle-20261204.md`, `docs/stories/1.2.1.story.md`, `docs/stories/README.md`, `docs/estado-do-projeto.md`.
