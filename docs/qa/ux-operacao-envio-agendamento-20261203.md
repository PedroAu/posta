# Revisão UX da operação de campanha — 03/12/2026

**Base:** `main` 7407304. Revisão de código e contratos; sem acesso ao host, AWS, banco operacional, destinatários ou provedor. Esta revisão não constitui parecer QA, aceite da Story 1.5 ou liberação de produção.

**Fontes de requisito:** Stories [1.1](../stories/1.1.story.md) AC1–6, [1.2](../stories/1.2.story.md) AC1–8, [0.2](../stories/0.2.story.md) AC2–9 e [1.5](../stories/1.5.story.md) AC1–9. O [estado consolidado](../estado-do-projeto.md) mantém `ready:false`, `p1ScopeClosed:false`, `migrationSourceEligible:false` e produção/envio em **NO-GO**. A Story 1.1 está InProgress; 0.2, 1.2 e 1.5 são Draft.

## Percurso observado

1. `Composer.tsx` escolhe segmento por tag ou lista fixa, assunto, remetente e blocos; mostra contagem elegível e prévia visual. A revisão persistida em `ApprovalPanel.tsx` mostra conteúdo/rodapé congelados, finalidade, janela, checks, contagens solicitada/elegível/excluída e identidades de versão/audiência. A aprovação é ação separada.
2. `ScheduleIntentPanel.tsx` usa aprovação inspecionada, data e offset explícitos e provedor pretendido. Registra uma **intenção** `pending_safety_gate`, sem fila ou envio, e bloqueia novas alterações quando a confirmação é incerta. O formulário foi ampliado neste candidato com resumo da revisão vinculada e prévia UTC antes da gravação; o backend segue como autoridade.
3. `QueueControls.tsx`, `UnresolvedAttempts.tsx`, `QueueReconciliation.tsx` e `CampaignReport.tsx` expõem pausa, cancelamento, retomada, resultados incertos e contagens reais separadas das simulações. `ProviderSettings.tsx` mostra diagnósticos SES com momento da consulta, quota e taxa quando disponíveis. A composição atual `server/app.mjs` devolve `ready:false`, recusa envio e não inicia em produção.

## Lacunas priorizadas

| Prioridade | Achado e efeito para o operador | Encaminhamento rastreável |
| --- | --- | --- |
| P0 operacional | A interface não pode afirmar que uma intenção será executada: scheduler automático, autoridade de origem, ingresso durável/replay e gates de produção seguem abertos. A data desejada pode passar sem materialização. | Manter a linguagem “intenção aguardando liberação”, status e motivo consultáveis. Só habilitar percurso produtivo após evidências/gates das Stories 1.1, 0.2 e 1.2; 1.5 consome o contrato, sem inventar liberação visual. |
| P1 UX | O botão “Enviar de verdade” mostra contagem elegível do `review` calculado, enquanto a aprovação vinculada usa snapshot próprio; o modal não repete identidade, finalidade e limites da janela. Um operador pode confirmar um número visual diferente do escopo aprovado, embora o servidor revalide. | Na Story 1.5, fazer o modal consumir a última inspeção da revisão aprovada, mostrar contagens e janela daquele snapshot e impedir confirmação visual se a leitura falhar. Cobrir stale/expiração com E2E; preservar gate de servidor. |
| P1 UX | A agenda antes deste candidato não mostrava o UTC efetivo ao informar data/offset. Também não repetia o vínculo da revisão ao lado da ação. | Candidato local em `src/ScheduleIntentPanel.tsx`: resumo da revisão, elegíveis e janela; prévia UTC marcada como local. E2E focado em offset inválido e UTC, sem jobs. |
| P1 UX | Quota/taxa aparecem em Configurações SES, mas não junto à decisão de disparo, e a verificação pode estar antiga ou ausente. A contagem da revisão não é prova de cota disponível. | Na Story 1.5, mostrar diagnóstico autenticado, origem e `checkedAt` no ponto de decisão apenas quando houver contrato operacional de frescor; se indisponível, exibir motivo e bloquear conforme gate canônico. Não copiar quota fixa nem inferir capacidade de uma consulta antiga. |
| P1 UX | O painel de intenção informa histórico `audit_inconsistent`/tentativa registrada e bloqueia ações, mas o relatório e os controles de fila ainda são áreas separadas. Um cancelamento de intenção não cancela jobs materializados; a distinção exige leitura de várias telas. | Na Story 1.5, ligar estados canônicos de intenção, materialização e fila no relatório com hora da leitura e ação adequada. Testar intenção cancelada com tentativa anterior e jobs existentes. |
| P1 operacional/UX | Descadastro ou supressão posterior ao snapshot prevalece no backend por contrato, mas o fluxo visual completo ainda não demonstra ao operador o resultado na campanha depois de replay/reinício. 0.2 continua Draft. | Após integração 0.2, E2E de 1.5 AC9 com contato suprimido após aprovação, replay e retomada; exibir contagem de suprimidos e motivo sem prometer aceitação de POST quando houve `503`. |
| P2 UX | “Prévia” no editor e “Salvar teste local” representam coisas distintas; o quadro de revisão ainda mistura ações de simulação, teste técnico, intenção e envio direto em uma mesma área. | Validar com operador a sequência da Story 1.5 AC1–2 em desktop/mobile, mantendo rótulos distintos e teste técnico claramente externo. Sem redesenho de marca. |

## Proposta de decisão no painel

Percurso rastreável: **público e conteúdo** → **simulação/prévia local** → **revisão persistida** (contagens, versão, audiência, finalidade e janela) → **aprovação vinculada** → **intenção com instante UTC e estado verificável** → **materialização/controles da fila** → **relatório e reconciliação**. Cada transição deve mostrar o resultado da última leitura e o motivo de bloqueio. `pending_safety_gate` nunca deve ser apresentado como envio futuro confirmado; aceite do provedor não deve ser apresentado como entrega.

Na situação atual, a interface pode permitir registrar uma intenção fechada em ambiente local, porém nenhuma tela deve indicar prontidão produtiva a partir de `provider.ready`, de uma aprovação ou de uma intenção isolada. O cancelamento de intenção vale antes da materialização; pausa/cancelamento da fila e tentativas incertas precisam permanecer ações e estados distintos.

## Verificação do candidato e QA ainda necessário

- E2E isolado `node tests/schedule-ui.e2e.mjs`: UTC antes do registro, ausência de prévia com offset inválido, revisão vinculada, confirmação incerta, cancelamento, concorrência e zero jobs. Não chama provedor.
- Gates locais: `npm run lint`, `npm run typecheck` e `npm run build` passaram; lint registrou seis informações sem erro. `npm test`: 2.243 testes, 2.149 aprovados, 94 ignorados, nenhuma falha. Esses gates não comprovam deploy ou uso operacional.
- @qa deve validar Story 1.5 AC1–9 em viewport desktop/mobile, teclado e acessibilidade, com backend/contatos sintéticos; incluir supressão posterior, resultado incerto, histórico imutável e separação de simulação/real. Isso não substitui a prova de scheduler, ingresso, fonte ou produção.

**Arquivos do candidato:** `src/ScheduleIntentPanel.tsx`, `tests/schedule-ui.e2e.mjs`, este relatório e a File List da Story 1.5. Sem mudança em CLI/API, AWS, configuração de envio ou execução externa.
