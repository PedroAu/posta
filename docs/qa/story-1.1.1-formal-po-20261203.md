# Validação formal PO — Story 1.1.1

Data: 2026-12-03. Base: `9928e27`. Resultado: **NO-GO, 6/10 (60%)**; status **Draft preservado**. Confiança alta no parecer, baixa na prontidão de implementação enquanto B1/B2 estiverem abertos. Nenhuma implementação, consulta AWS, implantação ou push.

O @po que escreveu o draft realizou esta validação formal; ela não é QA independente. A coordenação informou revisão documental prévia da ADR-020 e correção dos espaços finais, sem parecer QA versionado separado na base. Não se deduz desse relato aceite do contrato executável ainda pendente. [Registro estruturado, hashes e rubric](../../.ai/story-1.1.1-validation-20261203.json).

## Método e insumos

Executado sequencialmente `validate-next-story.md`, etapas 0–12, com `po-master-checklist.md` e `story-tmpl.yaml` do Core instalado. Core config: brownfield, PRD/arquitetura monolíticos, stories em `docs/stories`, CodeRabbit desabilitado. O checklist existe em `.aiox-core/product/checklists`, não no caminho legado `development/checklists`. O worktree não contém o Core: fontes instaladas foram lidas no workspace original e seus hashes registrados.

Os runners legados `validation-engine.js` e `run-validation.js` não existem. A [ADR-001](../architecture/decisions/ADR-001-aiox-story-lifecycle-validation.md) permite execução manual equivalente com regras, ordem, relatório e evidência preservados; essa ausência não é o motivo do NO-GO. `isCodeIntelAvailable()` retornou false; não foi inventado resultado de detecção de duplicatas. `EpicContextAccumulator.buildAccumulatedContext` retornou contexto vazio sem estado de sessão; o contexto foi obtido diretamente do PRD, arquitetura, índice e stories. As referências legadas de ferramentas ausentes foram substituídas por inspeção local de arquivos/git, sem rede.

Foram examinados a [story](../stories/1.1.1.story.md), as mães [1.1](../stories/1.1.story.md) e [0.2](../stories/0.2.story.md), [PRD](../product/posta-core-parity-prd.md), [arquitetura](../architecture/posta-core-parity-architecture.md), ADRs 001/018/020, nota de continuidade, revisão witness DO e contratos de reserva/reconciliação. As propriedades comerciais dos provedores e preços não foram revalidados: não são decisões necessárias para aceitar o modelo local.

## Bloqueios que permanecem

| ID | Finding e evidência | Correção necessária antes de Ready |
| --- | --- | --- |
| B1 | **Contrato executável incompleto.** ADR-020, “Estado e protocolo mínimos”, descreve conceitos; AC1/2/3/6 e Dev Notes da filha ainda remetem schema/interfaces para definição futura. Campos/tipos/limites/codificação, comandos/respostas e provas suficientes por transição não estão fechados. | @architect/@data-engineer definir contrato canônico, domínios de assinatura/digest, precondições/CAS, idempotência/status expirado, identidades/pins sintéticos, interfaces de reserva/reconciliação/auditor e vetores; registrar versão/hashes e revisão QA. Não exigir conta externa para desenhar esse modelo. |
| B2 | **Composição tentativa/fence não especificada.** ADR-020 item 6 do protocolo declara a composição exata como gate. AC5 pede mesmo árbitro e contenção, sem definir a interface/ciclo de vida e o observável que prova exclusão. | @architect definir reuso concreto do árbitro/fence, ownership/escopo, ordem reserva → origem → confirmação/retirada, recuperação da mesma tentativa após perda e pontos de injeção; QA revisar interleavings. Não usar callback permissivo ou leitura anterior como prova de fence. |

Não se pede implementação pronta antes de Ready. Pede-se especificação suficiente para não delegar decisões arquiteturais essenciais implicitamente ao desenvolvedor. A revisão do contrato ainda não existe porque esse contrato permanece aberto; QA documental anterior não substitui sua revisão.

## Correções mecânicas realizadas

- `quality_gate` passou de `@qa` para `@architect`, conforme conjunto permitido e mapeamento Code/Features/Logic do workflow; `@qa` permanece como revisor independente de evidências/implementação.
- Adicionadas seções Testing, Dev Agent Record com subseções e QA Results; normalizado skip notice CodeRabbit. Não foram preenchidos resultados fictícios de desenvolvimento.
- Atualizada a situação da ADR-020: integrada em `9928e27`, mas candidata. Preservados os hashes da origem do draft como histórico.
- Registradas validação NO-GO e pendências B1/B2 no checklist/changelog; File List inclui esta evidência. Stories mães e seus critérios não foram alterados.

## Cobertura sequencial do workflow

| Etapa | Resultado | Evidência/limite |
| --- | --- | --- |
| 0 — configuração/insumos | PASS | Core config, PRD, arquitetura, mães e template lidos; hashes no JSON. |
| 1 — template | Corrigido | Seções obrigatórias e registros futuros presentes; sem placeholders de template. Community Origin não se aplica. |
| 1.1 — executor | Corrigido | @dev distinto de @architect; ferramentas não vazias; QA independente preservado. |
| 2 — arquivos | PASS | Caminhos de reuso existentes; módulos novos identificados como proposta, não implementação. |
| 3 — UI | N/A | Piloto backend/CLI sem interface. |
| 4 — ACs | Parcial | AC1–7 com tarefas e resultados negativos; B1/B2 impedem contrato plenamente testável. |
| 5 — testes | Parcial | Workerd, processos reais, restore, revogação e regressões definidos; harness exato depende do contrato. |
| 6 — segurança | Parcial | Gates falsos, dados falsos, minimização e identidade; binding/protocolo ainda B1. |
| 7 — sequência | Parcial | Modelo antes da integração; contratos antes de desenvolvimento; sem dependência circular da conclusão integral da 1.1. |
| 8 — CodeRabbit | PASS/skip | Desabilitado; aviso canônico e revisão manual, sem tarefas artificiais de CodeRabbit. |
| 8.1 — code intelligence | N/A | Indisponível; reutilização dos contratos existentes conferida manualmente. |
| 9 — anti-alucinação | PASS | PRD e ADRs sustentam escopo; hipótese sintética não equivale a custódia comprovada. |
| 10 — prontidão dev | FAIL | Desenvolvedor teria de inventar detalhes B1/B2 para concluir os ACs. |
| 11 — relatório | PASS | Markdown + JSON, achados, hashes, rubric e limites. |
| 12 — lifecycle | PASS | Draft mantido; changelog 0.1.2 registra NO-GO; sem handoff para implementação. |

## Checklist PO master — brownfield sem UI

| Categoria | Resultado | Itens aplicáveis e exclusões |
| --- | --- | --- |
| 1. Setup | Parcial | Contexto existente, isolamento e preparação local definidos; caminhos novos do harness dependem B1/B2. Scaffolding greenfield N/A. |
| 2. Infraestrutura | Parcial | Ledger/schema antes de dados, testes e compatibilidade previstos; schema/serviço local não fechado (B1). Pipeline/deploy/canary N/A ao piloto sem implantação. |
| 3. Dependências externas | PASS no escopo | Trabalho offline e credenciais falsas; conta/API/DNS/CDN reais excluídos. Riscos de indisponibilidade e custódia registrados para etapa operacional. |
| 4. UI/UX | N/A | Sem frontend, design system, navegação ou alteração de fluxo público. |
| 5. Responsabilidade | PASS após ajuste | Desenvolvimento @dev, revisão de contrato @architect/@data-engineer, QA independente; decisões de recursos/custódia/orçamento do usuário. |
| 6. Sequência | Parcial | Recorte filho evita exigir conclusão da mãe; B1/B2 precedem implementação; 0.2 permanece Draft/NO-GO. |
| 7. Riscos brownfield | Parcial | Compatibilidade, fechamento, restauração em cópia e recuperação forward previstos; fence exato aberto. Migração de usuários, treinamento e operação real N/A. |
| 8. MVP | PASS no recorte | FR-017/020/034/035 e NFR-002/003/008/015/016; nenhuma nova oferta comercial. Completude do produto inteiro não é aceite desta filha. |
| 9. Documentação/handoff | Parcial | Fontes e reuso claros; detalhes de integração faltam B1/B2. Sem handoff dev enquanto NO-GO; guias de uso externo N/A. |
| 10. Pós-MVP | PASS no recorte | Prova operacional separada, observabilidade/hashes exigidos; não demanda analytics de produto ou serviços futuros. |

As exclusões são por escopo, não itens marcados como implementados. Risco de integração: alto. Mudança documental não afeta usuários; a futura integração candidata exige regressão de bootstrap/reconciliação. Não há rollback operacional planejado aqui: ensaios isolados preservam evidência e correção forward, conforme CR-008.

## ACs, riscos e prontidão

| AC | Cobertura de planejamento | Pendência |
| --- | --- | --- |
| 1 | Máquina de estados, identidade e rejeição de divergência | B1: schema/codificação/interface exatos. |
| 2 | CAS, vencedor único, retry exato e consumo permanente | B1: representação da cabeça/tentativa e verificação. |
| 3 | Falha por fronteira, SIGKILL, reabertura e status expirado | B1/B2: contrato da recuperação e pontos de observação. |
| 4 | Restore separado/conjunto, cold start e limite do clone indistinguível | B1: modelo verificável de encarnação/pin. |
| 5 | Revogação/retirada e interleavings | B2: árbitro/ownership, transições em voo e evidência de contenção. |
| 6 | Separação de identidades, factory de teste e gates falsos | B1/B2: interface e composição; regressões previstas. |
| 7 | Evidência/hashes e gates nominais | Completude de planejamento; execução será posterior à implementação. |

Cinco riscos principais: (1) leitura fresca usada como fence — B2; (2) restauração conjunta admitida por identidade simulada inadequada — B1; (3) timeout levando a nova tentativa/nonce — AC2/3 e vetores B1; (4) regressão dos contratos de bootstrap/reserva existentes — AC6/regressões; (5) sucesso local interpretado como independência operacional — limites explícitos, gates falsos e prova externa separada. Impacto no prazo não estimado: resolver B1/B2 antecede estimativa de implementação; não inventar duração.

Pontuação reproduzível: dez dimensões de um ponto no JSON. Rastreabilidade, escopo, ownership corrigido, template corrigido, estratégia de testes e riscos/compatibilidade completos = 6. Schema exato, interfaces concretas, composição de fence e contrato executável revisado = 0 cada. O total 6/10 é prontidão documental, não porcentagem de código entregue. Dois bloqueios críticos permanecem; não há GO condicional para começar toda a story.

## Próximo passo e verificações desta rodada

@architect/@data-engineer fecham B1/B2 em artefato versionado; @qa revisa adversarialmente o contrato e o plano do harness; @po revalida o draft contra esses bytes. Conta/custódia/orçamento não são bloqueios do piloto local. Continuam bloqueios para a futura prova operacional, que exige autorização específica e não remove gates das mães.

Verificação desta rodada: JSON parseável, hashes de insumos e story ajustada conferidos, links locais e checklist/changelog verificados, comparação completa contra `9928e27` sem erros de whitespace após adicionar os arquivos. Não foram executados testes funcionais, build, lint ou typecheck: esta rodada é validação de draft/documentação; a ADR-001 separa esses gates de conclusão/pre-push de Draft → Ready. Não se reutiliza PASS histórico nem se usa falta de dependências npm como causa deste NO-GO.
