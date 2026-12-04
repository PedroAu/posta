# Decisão PO — lifecycle dos recortes locais

**Checkpoint:** `a76c21f`, 04/12/2026, branch isolada `codex/posta-po-local-slices-20261204`. Revisão de lifecycle sobre as [Stories 0.2.1](../stories/0.2.1.story.md), [1.2.1](../stories/1.2.1.story.md) e [1.1.2](../stories/1.1.2.story.md). Esta decisão não é parecer QA funcional, seleção de release, qualificação da origem P1, aprovação AWS ou autorização de envio.

| Story | Decisão PO neste checkpoint | Próximo gate verificável |
| --- | --- | --- |
| 0.2.1 | **Manter Ready somente para implementação local fechada.** Os protótipos V5 e o baseline content-addressed continuam não selecionados. O comparador puro FD dos commits `6b117d9`/`132d801` está em worktree isolada, com re-review QA e arquitetura ainda pendentes neste checkpoint; não conta como release/verificador aceitos. A mãe 0.2 segue Draft/NO-GO. | @dev compor perfil, release, argv, allowlist e FD6 V5 com recusa de grant; produzir inventário exato por fase e prova de cinco processos/peers sob systemd isolado. @architect/@qa revisam os negativos, a composição, revogação e regressões antes de qualquer seleção/AC1–6. |
| 1.2.1 | **Manter Ready somente para implementação local de leitura.** A correção A1 e o seletor FD7 de fixture passaram em revisão [QA](story-1-2-1-fd7-selection-qa-review-20261204.md) e [arquitetural](story-1-2-1-fd7-architecture-review-20261204.md); o entrypoint operacional segue na auditoria integral. A mãe 1.2 segue Draft e AC9 aberto. | @dev apresentar um diff explícito de seleção do handler efetivo e provas pelo caminho realmente selecionado, preservando fallback source0017/V1 e recusas target0018. @data-engineer/@architect/@qa revisam AC3/AC5 e gates desse diff. AC9 da mãe exige, separadamente, baseline de responsividade e demais readsets. |
| 1.1.2 | **Manter Draft; NO-GO para conversor.** Os oráculos sintéticos V01/V18 passaram em [QA restrito](story-1-1-2-v0-storage-bag-qa-review-20261204.md), mas não provam transformação, autoridade ou conteúdo da origem P1. | @architect/@data-engineer fechar política por valor dos campos `D`, destino dos `H?`, credenciais/sessões legadas, `meta` e contrato de baseline sem predecessor; @po/proprietário decidir o tratamento de credenciais e evidência histórica. Depois, plano selado, conversor local e matriz adversarial AC1–6 com revisão QA precedem nova validação PO para Ready. |

Nenhuma dessas decisões fecha checklist de aceite funcional, altera status das mães, autoriza SourceCut, grant, ACK, `DeleteMessage`, remoção de barreira, agenda executável, implantação ou envio. A leitura P1 já registrada é diagnóstica e não qualifica o SQLite como fonte de migração. O próximo pacote AWS pós-P1 e quaisquer ações SSM/P2 dependem de gates e aprovações próprios. O checkout principal e os recursos externos não foram alterados por esta revisão.

**Evidência de qualidade disponível:** o [checkpoint combinado A1/baseline](local-integration-a1-baseline-20261204.md) registra lint, typecheck, build, Node 2.199 PASS/124 skips e Python 845 testes/108 skips, todos sem falhas. Depois dele, FD7 fixture e oráculos V0 tiveram testes dirigidos e gates nos pareceres citados; os gates completos da árvore final integrada ainda devem ser registrados pelo integrador. Resultado de uma fixture não é prova de host, banco real ou transmissão.

**Gates desta revisão documental em Node 26.14.0:** `git diff --check` e links das três stories para este parecer PASS; `npm run lint` PASS (seis infos, zero erros), `npm run typecheck` PASS, `npm run build` PASS e `npm test` PASS (2.333 testes, 2.202 PASS, 131 skips, zero falhas). Os logs locais `/tmp/posta-po-local-slices-{lint,typecheck,build,test}-20261204.log` têm SHA-256, na mesma ordem, `e8f7b819b74c82d7e8d8111ee44c34da18600554de622ef4b7a9406904a730b4`, `809ef3abe4a6d21938a073d6e19ae7a489347937b99131a3ee1ed12ce36dadb5`, `e2ee6aeabcf29b0c9350874aa61c2081b05e03c3385038061f5a3bf7ed2a011d` e `dfea159b67e78f98ced1b89839f5fe7252b39468d03e0ba75234bb58f11e3dbe`. Nenhum script Python mudou nesta worktree. Estes gates exercitam a base do checkout, não comprovam os próximos ACs.

## Checklist PO e File List

- [x] Estados, dependências e próximos gates das três filhas confrontados com stories e pareceres independentes.
- [x] Distinção entre fixture, seleção efetiva e operação real preservada.
- [x] Nenhuma promoção de status, aceite AC ou autorização externa inferida dos testes locais.
- [ ] Revalidar após a composição V5 selecionável, o diff de seleção efetiva 1.2.1 e o contrato/plano V0 selados.

File List deste parecer: `docs/qa/posta-po-local-slices-lifecycle-20261204.md`, `docs/stories/0.2.1.story.md`, `docs/stories/1.2.1.story.md`, `docs/stories/1.1.2.story.md`.
