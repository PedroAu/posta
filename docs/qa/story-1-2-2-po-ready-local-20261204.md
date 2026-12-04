# Story 1.2.2 — validação PO para diagnóstico local fechado

Data: 04/12/2026. Base examinada: Draft `0a7f637`. Veredito: **GO para `Ready` somente para implementar o diagnóstico local**. A Story mãe [1.2](../stories/1.2.story.md) permanece `Draft`, AC9 aberto e nenhum agendamento produtivo ou envio é autorizado.

## Critérios confrontados

| Item | Resultado PO |
| --- | --- |
| Rastreabilidade e escopo | Os seis ACs da [filha](../stories/1.2.2.story.md) vêm de 1.2 AC4–6/9, [ADR-019](../architecture/decisions/ADR-019-operacoes-agendamento.md) e do [diagnóstico de fases](schedule-ac9-phase-diagnostic-20261204.md). O recorte mede e testa o tick fechado em fixture; não altera protocolo FD7, autoridade, schema, release ou admissão. |
| Dependência concreta | A [fixture de processos separados](ac9-separated-processes-20261204.md) já existe e teve [QA local](ac9-separated-readsets-qa-review-20261204.md) para integração. O Draft foi ajustado para **estendê-la**, sem recriar uma segunda topologia. A mãe 1.2 depende de 1.1/0.2 para operação real, mas o diagnóstico fechado pode avançar em paralelo a V5. |
| ACs verificáveis | AC1 fixa isolamento e flags falsas; AC2 atribui fases/operação/head e minimiza logs; AC3 exige estados/tempos brutos das quatro classes de sonda, sem chamar 404/503 de sucesso; AC4–5 injetam falhas e mudança de elegibilidade com contagens, head, prova e marcador único; AC6 exige hashes, comandos, limites e pareceres independentes. Nenhum AC afirma aceitar AC9. |
| Fronteira transacional | Após GO arquitetural informado pela coordenação para o escopo local, AC4/Testing explicitam a regra já prevista na ADR-019: não manter transação SQLite nem prova/readset pré-`observeHead` durante espera externa; reabrir transação e refazer prova/fence antes de continuar. Alterar orçamento FD7, cache de prova, passagem de prova entre `await`s ou granularidade de commits exige decisão @architect e QA antes de código. |
| Qualidade/lifecycle | @dev é executor; @architect/@data-engineer/@qa revisam o resultado. Lint, typecheck, `npm test`, build e teste Linux dirigido são gates de implementação. O @po pode fazer `Draft → Ready`; `Ready → InProgress` cabe ao @dev. O resultado pode ser diagnóstico de bloqueio, com `ac9Accepted:false` e `externalMessagesSent=0`, sem prometer baseline aprovada. |

Os links locais e âncoras dos ACs foram conferidos. Os gates npm registrados por @sm passaram no checkout base e não verificam a futura implementação. Este parecer não reexecuta suites nem altera código, AWS, SES, host ou envio.

## Próximo handoff

- [x] Corrigir a tarefa redundante de construir uma fixture multiprocesso nova; reaproveitar o harness existente.
- [x] Inserir o negativo de espera externa, nova transação/prova/fence após `observeHead`.
- [x] Atualizar Status, Change Log, checklist, índice e File List da filha.
- [ ] @dev iniciar implementação local e registrar `Ready → InProgress` conforme lifecycle.
- [ ] @architect/@data-engineer/@qa verificar instrumentação, negativos e interpretação das sondas antes de qualquer afirmação de baseline ou AC9.

**File List:** `docs/qa/story-1-2-2-po-ready-local-20261204.md`, `docs/stories/1.2.2.story.md`, `docs/stories/README.md`.
