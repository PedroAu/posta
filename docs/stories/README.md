# Backlog AIOX — evolução do núcleo do Posta

**Estado:** planejamento local  
**Fonte de produto:** [PRD](../product/posta-core-parity-prd.md)  
**Fonte arquitetural:** [Arquitetura](../architecture/posta-core-parity-architecture.md)

**Sprint crítico de 02/12/2026:** Prioridade às Stories 1.1 e 0.2, especialistas em paralelo e envio fechado. O [incremento atual](../qa/dispatch-runtime-integrity-20261202.md) fixou o runtime do dispatcher por hash/FD, âncora V2 e trust store; ampliou o manifesto do supervisor. Testes Linux de integridade e despacho/recuperação com mTLS passaram, assim como lint/typecheck/testes/build. O instalador preserva o alias Python. A composição completa sob systemd ainda está em integração; produção depende da prova integrada e das validações de autoridade, ingressos/SQS, contenção e recuperação AWS. Este incremento não alterou recursos AWS.

## Limites do tracking

O projeto possui `.aiox-core/core-config.yaml` local com `coderabbit_integration.enabled: false`; o skip notice canônico e revisão manual se aplicam. As stories permanecem a autoridade local de planejamento, sem sincronização ClickUp/PM tool ou uso de Git remoto, branch ou commit nesta atualização. Isso não altera código, produção, gates ou envio.

Em 05/11/2026, a interface recebeu uma fatia local de revisão/aprovação de campanha, cuja [revisão independente](../qa/approval-ui-window-independent-final-20261105.md) é parcial e não conclui a [Story 1.5](1.5.story.md). Foram revisados parcialmente os [bytes do catálogo do spool](../qa/story-0.5-spool-catalog-bytes-independent-recheck-20261105.md), as [capacidades do executor por fase](../qa/story-0.5-async-commit-phase-independent-recheck-20261105.md) e o [inventário Linux](../qa/host-inventory-independent-recheck-20261105.md), ainda sem validação operacional. Na rodada mais recente informada pelo orquestrador, **466/466 testes** passaram tanto no Node 25 quanto no Node 22.23.3 locais; lint, typecheck e build retornaram exit 0, com uma informação no lint. Esses resultados não provam autoridade, fencing, publicação, ACK ou funcionamento do host AWS; os estados e gates permanecem os da tabela.

Em 05/11/2026, a continuação local incluiu a correção de formatos do one-click, schema gerenciado do spool, replay SNS, inspeção de manutenção e bootstrap V2; as evidências e limites constam das Stories [0.2](0.2.story.md), [0.5](0.5.story.md) e [1.1](1.1.story.md). Na rodada mais recente, o orquestrador informou **437/437 testes** em cada um dos Nodes 25 e 22.23.3, além de lint, typecheck e build com exit 0 e uma informação no lint. O bootstrap V2 ainda não está ligado ao entrypoint de produção; `resume` permanece fechado e não há fencing comprovado. A sessão AWS estava expirada na última consulta e o servidor não foi verificado. Esses resultados não alteram os estados ou gates abaixo.

## Backlog e dependências

| Ordem | Story/épico | Resultado | Dependências | Estado |
| --- | --- | --- | --- | --- |
| 1 | [0.0](0.0.story.md) | Gates locais separados de lint, typecheck, testes e build | — | Done |
| 2 | [0.1](0.1.story.md) | Migrations e preflight CLI | 0.0 | Done — QA CONCERNS |
| 3 | [1.1](1.1.story.md) | Versão/revisão/aprovação vinculada | 0.1 | InReview |
| 3.1 | [1.1.1](1.1.1.story.md) | Piloto local de continuidade do witness spool; prova operacional separada | Contrato local ca73ff9, GO PO 9/10 e [QA do recorte 6a](../qa/story-1-1-1-slice6a-qa-review-20261204.md) somente para integração local | InProgress por @dev; AC3/6, custódia externa e produção bloqueados |
| 3.2 | [1.1.2](1.1.2.story.md) | Plano local V0→0018 e protocolo administrativo sem histórico autenticado | 1.1/1.2, P1 diagnóstico; [manifesto/oráculos V0 sintéticos](../qa/story-1-1-2-v0-manifest-oracles-qa-review-20261204.md) integrados | Draft — política, plano selado, conversor e P1 elegível pendentes; sem operação externa |
| 3a | [0.3](0.3.story.md) | Ensaio isolado de spool e replay sintéticos | 0.1; independente do runtime da 1.1 | Done — QA CONCERNS, somente sintético |
| 3a.1 | [0.4](0.4.story.md) | Ensaio sintético de índice HMAC e publicação de gerações | 0.3; independente do runtime da 1.1 | Done — QA CONCERNS, somente sintético |
| 3a.2 | [0.5](0.5.story.md) | Biblioteca privada de spool e replay | 0.3; ADR-011 revisada com ressalvas | Done — QA CONCERNS, sem ativação operacional |
| 3b | [0.2](0.2.story.md) | Ingresso durável de descadastros e feedback durante manutenção | 0.1; contratos de contenção/recuperação da 1.1 estabilizados | Draft — validação PO NO-GO |
| 3b.1 | [0.2.1](0.2.1.story.md) | Perfil FD6 spool versionado e composição fechada, somente local | ADR-021, emenda FD29/30 e [GO QA documental do primeiro gate de cinco processos](../qa/story-0-2-1-v5-first-composition-qa-20261204.md) | InProgress local por @dev; release V5/AC1–6 bloqueados, sem grants/ACK/envio |
| 4 | [1.2](1.2.story.md) | Agenda real idempotente | 0.1, 1.1 | Draft |
| 4.1 | [1.2.1](1.2.1.story.md) | Readset local de `intake.unsubscribe.inspect` no target 0018 | Seleção efetiva e prova sintética 128+1 pelo FD7 no código local; [QA aceitou AC1–5 localmente](../qa/story-1-2-1-story-qa-gate-20261204.md); 1.2 mãe permanece Draft | Done — QA CONCERNS somente local; AC9, P1 real, deploy e envio bloqueados |
| 4.2 | [1.2.2](1.2.2.story.md) | Diagnóstico multiprocesso das fases do tick fechado e AC9 | Story 1.2/ADR-019; estende [fixture de processos separados](../qa/ac9-separated-processes-20261204.md); [GO PO local](../qa/story-1-2-2-po-ready-local-20261204.md) | Ready somente para diagnóstico fechado; `externalMessagesSent=0`, `ac9Accepted:false`; mãe 1.2 Draft, sem AWS/SES real |
| 5 | [1.3](1.3.story.md) | Reconciliação e controles | 1.1, 1.2 | Draft |
| 6 | [1.4](1.4.story.md) | Cronologia e relatório canônico | 1.1–1.3 | Draft |
| 7 | [1.5](1.5.story.md) | Fluxo do painel e E2E | 1.1–1.4 | Draft |
| 8 | Epic 2 | Múltiplas tags, atributos e segmentos dinâmicos | Fase 1 concluída | Backlog |
| 9 | Epic 3 | Eventos, tracking e relatórios avançados | Epic 2/decisões de privacidade | Backlog |
| 10 | Epic 4 | Formulários, double opt-in, preferências e automações | Epics 2–3 | Backlog |
| 11 | Epic 5 | Operação, entregabilidade e recuperação comprovadas | Epics 1–4 | Backlog |
| 12 | Epic 6 | Identidade, isolamento, quotas, cobrança e SaaS | Fases 1–5 + autorização | Backlog bloqueado |

Epics 2–6 devem ser decompostos em stories somente quando seus gates/decisões pendentes estiverem resolvidos. Essa regra evita inventar modelo de dados, retenção, conversão, fila, identidade ou cobrança.

## Invariantes comuns às stories

**Atualização local de 05/11/2026:** as migrations `0005` e `0006` e a [ADR-019](../architecture/decisions/ADR-019-operacoes-agendamento.md) fornecem a base local das intenções e da reconciliação de operações. A [rechecagem das rotas legadas](../qa/adr-019-legacy-endpoints-independent-recheck-20261105.md) confirmou o fechamento dos POSTs no processo atualizado, e a [rechecagem da interface](../qa/schedule-ui-adr019-concurrency-recheck-20261105.md) examinou concorrência no fluxo local. Uma intenção `pending_safety_gate` ainda aguarda validação e não significa agendamento efetivo ou envio; o executor real de scheduler e autoridade operacional permanecem pendentes. Processos antigos precisam de contenção e drenagem.

No ingresso, a [guarda do coordenador](../qa/story-0.2-async-coordinator-guard-independent-20261105.md) e a [identidade das bases do replay](../qa/story-0.5-async-replay-journal-independent-recheck-20261105.md) passaram nas verificações locais descritas nos pareceres, com limites de autoridade, fencing e durabilidade operacional ainda abertos. Na rodada informada pelo orquestrador, a suíte passou 510/510 testes tanto no Node 25 quanto no Node 22.23.3; lint retornou exit 0 com quatro informações, e typecheck e build retornaram exit 0. Esses resultados locais não encerram as stories nem autorizam produção, saída de manutenção ou envio.

- Aprovação vincula versão e audiência; alteração invalida.
- Teste, aprovação, provedor, habilitação, agenda e execução são gates separados.
- Resultado ambíguo nunca é repetido automaticamente.
- Consentimento/supressão são revalidados imediatamente antes da transmissão.
- Estados operacionais não são inferidos uns dos outros.
- Tenant é derivado da identidade autenticada.
- CLI/contrato precede o painel.
- Lint, typecheck, testes e build são gates locais separados antes das stories de código.
- Migrações preservam o piloto RH Cursos e não habilitam envio.

## Resultado do story draft checklist e revalidação PO

| Story | Correção local aplicada | Resultado da segunda rodada PO | Estado/lifecycle |
| --- | --- | --- | --- |
| 0.0 | Gates locais de lint/typecheck implementados e validados sem alterar runtime/envio | **QA Gate PASS** após implementação e execução dos quatro gates do Artigo V | **Done** |
| 0.1 | CLI/version store, snapshot/manifesto sob lock, `down` fail-closed, prontidão operacional, fixture e documentação implementados | **QA CONCERNS**, 90/90 testes; quiescência e restauração em cópia permanecem exigidas para operação | **Done**; nenhuma migration operacional, publicação ou envio autorizado |
| 0.2 | Draft para ingressos duráveis e reconciliação durante manutenção, derivado da ADR-008 | **NO-GO — 5,8/10**; dependência 1.1 não estabilizada, contratos de dados, segurança, durabilidade e cutover pendentes | **Draft**; não comprova disponibilidade dos endpoints durante manutenção |
| 0.2.1 | Fatia local de perfil/FD6 e recusas para spool, preservando main V4 | **GO PO para implementação local fechada** após emenda de posse e [GO QA documental do primeiro gate de composição](../qa/story-0-2-1-v5-first-composition-qa-20261204.md); cinco processos, policy/FDs e release ainda exigem prova | **InProgress** local por @dev; V5/AC1–6 bloqueados; não promove a 0.2 nem abre issuer, grants, ACK ou envio |
| 0.3 | Harness sintético separado para ensaiar spool e replay entre bancos | **QA CONCERNS**, critérios da fatia sintética cobertos; isolamento sujeito à fronteira documentada | **Done**; não altera nem aprova os requisitos da 0.2 |
| 0.4 | Índice de tokens, geração e publicação com chaves efêmeras e dados sintéticos | **QA Gate CONCERNS** para o escopo sintético concluído | **Done — CONCERNS**; não constitui receptor, segredo operacional ou aprovação da 0.2 |
| 0.5 | Biblioteca privada local de spool e replay, derivada da ADR-010 | **QA Gate CONCERNS** para a biblioteca e seus limites documentados | **Done — CONCERNS**; não promove 0.2 e não habilita receptor ou envio |
| 1.1 | Contratos de revisão, aprovação, audiência, concorrência, compatibilidade e janela refinados conforme ADR-002 | [Implementação e recuperação locais verificadas](../qa/story-1-1-local-acceptance-20261214.md) | **InReview** para o escopo local. Produção e envio bloqueados. |
| 1.2 | Auditoria dos controles e baseline verificável de não bloqueio | **GO local de conteúdo — 8,5/10**; NO-GO anterior superado | Draft; após 0.1 e 1.1 concluídas; lifecycle formal bloqueado |
| 1.3 | Catálogo de decisões, consistência temporal, privacidade e retenção | **GO local de conteúdo — 8,5/10**; NO-GO anterior superado | Draft; após 0.1–1.2 concluídas; lifecycle formal bloqueado |
| 1.4 | FR-018 parcial, indisponibilidade, confiabilidade/ruído e proprietário autenticado | **GO local de conteúdo — 8,5/10**; NO-GO anterior superado | Draft; após 1.1–1.3 concluídas; lifecycle formal bloqueado |
| 1.5 | E2E de supressão/histórico e `npm run verify:ui` | **GO local condicionado — 8,5/10** | Draft; após contratos 1.1–1.4 concluídos; lifecycle formal bloqueado |

Esta tabela preserva resultados históricos de [`po-validation.md` §9](po-validation.md#9-segunda-rodada-de-validação-po--25102026), atualizados pelas decisões formais mais recentes. A Story 0.1 concluiu QA local com `CONCERNS`; seus limites operacionais permanecem aplicáveis. A revalidação formal da 1.1 está em [relatório local](../../.ai/story-1.1-revalidation-20261103.json); o NO-GO anterior permanece no [relatório histórico](../../.ai/story-1.1-validation-20261103.json). Os `GO` históricos das demais stories confirmam somente suficiência de conteúdo local e não promovem status. CodeRabbit está desabilitado e usa revisão manual.

O [QA da 0.3](../qa/gates/0.3-ensaio-sintetico-de-spool-e-replay-idempotente.yml) comprova apenas a fatia de fixture, com `CONCERNS` sobre isolamento e TOCTOU; não autoriza reutilizar o helper como fronteira operacional. A [análise PO pós-0.3](0.2-pos-0.3-avaliacao-po-20261103.md) detalha a sequência sem circularidade: estabilizar e validar interfaces da 1.1; desenvolver fatias sintéticas independentes; completar e validar conjuntamente a barreira 1.1/0.2 antes de qualquer retomada de envio. A 0.2 permanece Draft/NO-GO.

### Continuação local de 05/11/2026

A [rechecagem do receptor/coordenador experimental](../qa/story-0.2-coordinator-http-independent-recheck-20261105.md) passou os cenários examinados; o receptor continua respondendo `503` e não comprova ACK durável. O core possui integração V2 **interna**, cuja [revisão da composição](../qa/story-1.1-app-core-v2-accessor-independent-final-20261105.md) e [revisão do store](../qa/story-1.1-validated-store-independent-recheck-20261105.md) passaram parcialmente em fixtures; bootstrap público, fencing e saída de manutenção continuam fechados. A [verificação independente no Node 22](../qa/sqlite-capability-node22-independent-20261105.md) confirma recusa da API transacional ausente nos caminhos examinados. O orquestrador registrou 389/389 testes em cada um dos Nodes 25 e 22.23.3 locais, além de lint, typecheck e build exit 0; o lint produziu uma informação. Isso não comprova a imagem Linux/ARM nem operação real.

O [inventário AWS somente leitura](../qa/aws-readonly-inventory-filter-independent-final-20261105.md) foi revisado em testes sintéticos, sem consultar a conta. A sessão local `rhcursos` permanece expirada; o usuário informou que renovaria o acesso, mas o servidor escolhido ainda não foi verificado nesta rodada. Os estados acima e os gates humanos permanecem inalterados.

## Gates humanos

**Verificação local de 05/11/2026:** conforme execução do orquestrador, lint (exit 0, uma informação em regex), typecheck, **340/340 testes** e build passaram; `npm audit --omit=dev` retornou zero achados. A [auditoria de dependências](../qa/dependency-security-update-20261105.md) registra três achados moderados de desenvolvimento. Os testes foram em Node 25; Node 22 da imagem não estava disponível localmente e o daemon Docker não pôde ser consultado. As sessões AWS locais estavam expiradas, portanto não houve confirmação atual do servidor. Esta evidência não comprova deploy, durabilidade física ou operação real.

Em 05/11, o proprietário escolheu o servidor AWS já registrado como alvo inicial; os registros de sua implantação são históricos, e seu estado atual não foi verificado. As migrations locais `0003` (identidade SNS) e `0004` (operações/tentativas) têm revisões parciais, sem aplicação à base operacional. A cópia local recusa iniciar em produção; a composição V2, o receptor durável e a autoridade externa permanecem pendentes. A [revisão do entrypoint](../qa/adr-017-entrypoint-independent-recheck-20261105.md) e as propostas [ADR-017](../architecture/decisions/ADR-017-integracao-manutencao-v2.md)/[ADR-018](../architecture/decisions/ADR-018-autoridade-externa-frescor.md) não constituem liberação operacional.

Estas stories não autorizam envio externo, mudança de `SEND_ENABLED`/`TEST_SEND_ENABLED`, deploy, contratação, aumento de gastos ou abertura comercial. Cada um permanece uma decisão humana separada e vinculada ao artefato concreto correspondente.
