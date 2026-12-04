# PO — lifecycle dos recortes 6a, V5 fechado e V0 sintético

Data: 04/12/2026. Checkpoint integrado `2387a10`. Revisão documental de [1.1.1](../stories/1.1.1.story.md), [0.2.1](../stories/0.2.1.story.md) e [1.1.2](../stories/1.1.2.story.md), sem alteração de código ou operação externa.

| Story | Decisão PO | Próximo gate |
| --- | --- | --- |
| **1.1.1** | `InProgress` local, após transição `Ready → InProgress` registrada por @dev no recorte 6a. [QA](story-1-1-1-slice6a-qa-review-20261204.md) deu GO somente para integrar a fixture multiprocessos: 20/20 composição, 37/37 regressões. A disputa de lock é cooperativa no mesmo host/diretório, com origem e witness sintéticos. **AC3/6, custódia externa e produção BLOCK.** | Completar matriz AC1–7, contenção/autoridade independente e prova operacional antes de handoff `InReview`. |
| **0.2.1** | `InProgress` local. O [contrato do primeiro gate de cinco processos](../architecture/spool-v5-first-real-composition-gate-20261204.md) recebeu [GO QA documental](story-0-2-1-v5-first-composition-qa-20261204.md) para @dev implementar a fixture fechada. **Release V5, `mode(runtime)` positivo, AC1–6, grants e produção BLOCK.** A mãe 0.2 segue `Draft`. | Executar a composição real de cinco processos e inventário integral por fase sob policy revisada; testar recusas e regressão V4. |
| **1.1.2** | `Draft`. O [manifesto e oráculos V0 sintéticos](story-1-1-2-v0-synthetic-manifest-state-oracles-20261204.md) tiveram [GO QA somente para integração local](story-1-1-2-v0-manifest-oracles-qa-review-20261204.md): 12/12 focados e 6/6 contraprovas; `planSealed:false`. **Ready, AC1–6, baseline/geração e P1 real BLOCK.** | Fechar política por campo/valor, credenciais e protocolo administrativo; depois plano selado, conversor e matriz de falhas, sem inferir autoridade de P1. |

As mães 1.1/0.2/1.2 e o gate de envio não mudam por estes recortes. A filha 1.2.1 já teve QA `Done — CONCERNS` **local**, com AC9/produção da mãe 1.2 bloqueados. Nenhum parecer deste checkpoint autoriza AWS, implantação, ingresso durável, ACK, `DeleteMessage`, agendamento executável ou envio.

## Checklist PO

- [x] Conferir status e Change Log das três Stories contra os pareceres QA integrados.
- [x] Atualizar índice, estado consolidado e File Lists faltantes de 1.1.1/0.2.1.
- [x] Preservar 1.1.2 `Draft`, 0.2.1/1.1.1 `InProgress` e mães sem promoção.
- [ ] Revalidar lifecycle após implementação e gate funcional específicos de cada filha.

**File List:** `docs/qa/posta-po-lifecycle-slice6a-v5-v0-20261204.md`, `docs/stories/README.md`, `docs/estado-do-projeto.md`, `docs/stories/1.1.1.story.md`, `docs/stories/0.2.1.story.md`.
