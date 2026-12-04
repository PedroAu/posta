# Story 1.2.1 — decisão PO após gate QA local de AC3/AC5

Data: 04/12/2026. Checkpoint integrado `4cdf26b`. Escopo: lifecycle da [Story 1.2.1](../stories/1.2.1.story.md), sem alterar código, AWS ou operação externa.

## Decisão

O [gate QA consolidado](story-1-2-1-ac3-ac5-final-qa-gate-20261204.md) deu **GO formal QA local para AC3 e AC5** no handler selecionado do código integrado. A matriz inclui SQL/NULL/multiplicidade, páginas 128/129 pelo FD7, negativos de cursor/root/schema/fence, duas fases/FD6/latch e fallback source0017/V1. QA repetiu 39/39 testes Linux e conferiu os gates integrados: lint, typecheck, build, `npm test` 2.346 testes/zero falhas e Linux final 15/15. Não resta lacuna funcional **local** de AC5 no escopo revisado.

**Status: manter `InProgress` por ora.** A regra `.claude/rules/story-lifecycle.md` atribui `InProgress → InReview` ao @dev quando conclui a implementação e registra a transição no Change Log. QA não fez essa transição, e PO não a fará em seu lugar. O próximo passo de lifecycle é @dev conferir o checklist e File List completos da filha, declarar o recorte local concluído e registrar `InProgress → InReview`; então @qa decide o gate da Story em seu status próprio. O GO local de AC3/AC5 não muda automaticamente o status para `InReview` ou `Done`.

**Limite de aceite:** AC3/AC5 estão aceitos formalmente por QA **somente no código local e nas fixtures**. A história de 129 cancelamentos foi montada contornando temporariamente a trigger, não representa writes normais do produto; o head remoto é simulado e a instrumentação não conta diretamente as páginas internas do FD7. O [parecer QA](story-1-2-1-ac3-ac5-final-qa-gate-20261204.md) considerou essa prova suficiente para o contrato local, sem conferir origem/autoridade do host.

**Release global: BLOCK.** AC9 da Story 1.2 exige baseline representativa de responsividade e os demais readsets; a mãe continua `Draft`. P1 real, fonte/autoridade, implantação, ingresso durável, ACK, agendamento executável e envio continuam sem autorização. Aceite QA local desta filha não substitui os gates operacionais ou a regra de pre-push da Constitution.

## Checklist PO

- [x] Conferir o gate QA AC3/AC5, revisão convergente e limites sintéticos.
- [x] Distinguir aceite funcional local de AC9 e release em Story, índice e estado consolidado.
- [x] Preservar `InProgress` até transição registrada pelo @dev, conforme Story Lifecycle.
- [ ] @dev concluir handoff da filha e registrar `InProgress → InReview` se todos os ACs locais e File List estiverem completos.
- [ ] @qa decidir o gate de Story no status apropriado; AC9/produção seguem em trilha separada.

**File List:** `docs/qa/story-1-2-1-ac3-ac5-po-lifecycle-20261204.md`, `docs/stories/1.2.1.story.md`, `docs/stories/README.md`, `docs/estado-do-projeto.md`.
