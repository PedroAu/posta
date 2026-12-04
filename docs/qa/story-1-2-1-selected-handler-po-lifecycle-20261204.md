# Story 1.2.1 — revalidação PO após seleção efetiva local

**Checkpoint revisado:** `d05a927` e [gates integrados](local-integration-effective-unsubscribe-20261204.md), 04/12/2026. Esta revisão é de lifecycle e escopo: não substitui os pareceres [QA](story-1-2-1-effective-selection-qa-review-20261204.md), [arquitetural](story-1-2-1-effective-selection-architecture-review-20261204.md) e [de dados](story-1-2-1-effective-selection-data-review-20261204.md), nem autoriza implantação, banco real ou envio.

## Decisão

O código **local integrado** seleciona `executeOperationalPublicTokenLookupSelected` no handler efetivo de `intake.unsubscribe.inspect`. No target0018 exato, usa o readset autenticado; source0017/V1 preserva auditoria integral e V2 intermediário ou erro de prova retorna 503. Portanto, descrições de **estado corrente** que diziam que o handler operacional ainda chamava sempre a auditoria integral ficaram obsoletas. Os relatos de checkpoints anteriores permanecem históricos quando identificados por data/commit.

| Tema | Decisão PO |
| --- | --- |
| AC3 | **Evidência técnica local convergente, sem aceite formal da story.** QA e arquitetura revisaram duas fases, FD6, fence e latch; dados revisou a equivalência e o ingress diagnóstico. A árvore integrada passou os gates abaixo. Isso não atesta autoridade/processos da release ou host. |
| AC5 | **BLOCK para aceite.** Ainda falta a contraprova de 129 linhas pelo FD7 público **selecionado**; a prova histórica 128+1 foi no gateway/readset de fixture. Os outros vetores e revisões não substituem esse percurso. A seleção de código local não retroage para cumprir a exigência de prova antes do aceite. |
| AC9 da Story 1.2 | **BLOCK.** Baseline representativa de responsividade e demais readsets continuam abertos; a mãe 1.2 permanece `Draft`. |
| Status da 1.2.1 | **`Ready` preservado neste parecer PO**, sem marcar `InReview`/`Done`. A implementação local já começou; a regra de lifecycle do ambiente AIOX reserva `Ready → InProgress` e o Change Log correspondente ao @dev. Solicitar a correção por @dev; ela não implica aceite de AC3/AC5 ou produção. Na Story 0.2.1, @dev já registrou a transição local para `InProgress` em `338e8e2`; release V5 e AC1–6 continuam bloqueados. |

Critério de autoridade conferido em `.claude/rules/story-lifecycle.md` do checkout principal; esse arquivo de configuração local não integra esta branch.

Há uma transição `Ready → InProgress` preparada por @dev junto da prova pública 129 em worktree isolada, ainda sem revisão e integração neste checkpoint. Ela não é antecipada como status da árvore integrada neste parecer.

O [relatório integrado](local-integration-effective-unsubscribe-20261204.md) registra lint, typecheck e build PASS; `npm test` 2.345 testes/2.202 PASS/143 skips/zero falhas; FD7/readset/GET/QA/arquitetura/dados/`queue.result` em Linux **43/43 PASS serial**; ingress fechado sete casos e cliente SNS sete modos, ambos sem ACK/envio. A tentativa Linux inicial paralela ficou sem progresso em `queue.result` e foi interrompida (exit 1); **não é gate aprovado** nem tem causa estabelecida. Depois do npm, a repetição serial passou 43/43. Python completo anterior após V5 passou 869 testes/116 skips/zero falhas; nenhum Python mudou desde então. Esses são gates locais, não benchmark nem prova de host.

**Gates desta revisão documental:** Node 26.14.0; lint PASS (seis infos), typecheck PASS, build PASS, `npm test` PASS (2.345 testes, 2.202 PASS, 143 skips, zero falhas), links novos e `git diff --check` PASS. Logs locais `/tmp/posta-po-selected-{lint,typecheck,build,test}-20261204.log`, SHA-256 respectivamente `d5293ef4464d9ffa79ca66dc3bcd287444a9da63b4df8edfb6b01045b2706ad4`, `809ef3abe4a6d21938a073d6e19ae7a489347937b99131a3ee1ed12ce36dadb5`, `12a7a56ea8c8ff33417e4e4f14ec9443e5465b60cd4774af1338f98082f68b63`, `f6c16983d94de4abd16b3c397bad4ed67d760d48e259c4aab5c9a3d75a7e8697`. A suíte começou antes dos últimos ajustes de prosa, sem mudança de código; links e diff dos bytes documentais finais foram conferidos separadamente. Nenhum Python foi alterado nesta revisão.

## Próximo gate

1. @dev registra a transição de lifecycle para `InProgress` com Change Log, preservando os limites locais.
2. @dev/@qa reproduzem 129 linhas e reproof pelo FD7 público selecionado, com fonte/snapshot, comando, resultado e limite; @architect/@data-engineer conferem equivalência e fence desse percurso. Então @qa pode reavaliar AC5 e o aceite formal de AC3 na árvore integrada.
3. AC9 e operação externa seguem separados: baseline de responsividade e demais readsets, qualificação da origem, autoridade/ingressos, release, observabilidade e aprovações específicas antes de qualquer envio/agendamento real.

## Checklist e File List

- [x] Código efetivamente selecionado, revisões independentes e gates integrados confrontados.
- [x] Divergência entre descrições de estado corrente e histórico corrigida na Story/estado/índice.
- [x] AC3 técnico separado de aceite formal; AC5/AC9 preservados abertos.
- [ ] @dev registrar `Ready → InProgress` e concluir a prova 129 pelo FD7 antes de solicitar novo aceite.

File List: `docs/qa/story-1-2-1-selected-handler-po-lifecycle-20261204.md`, `docs/stories/1.2.1.story.md`, `docs/stories/README.md`, `docs/estado-do-projeto.md`.
