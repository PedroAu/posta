# Preparação inicial autenticada V2 — 2026-12-03

## Implementação e cobertura

Initial deixa de exigir quatro auditorias completas quando uma decisão privada e original seleciona o novo handler fixo. O gateway autentica journal/head e a raiz externa, refaz o readset inteiro depois de reserve/observe na transação de escrita, verifica FD6/FD8/tempo/geração e compara os eventos exatos antes de journal+head. Recibo confirmado mantém a fase original privada. Outras fases e schemas desconhecidos conservam seus caminhos existentes.

Há dois pins explícitos, compilados das migrações reais 0016 e 0017. Não se aceita intervalo de versões. Os 12 objetos de tabela de escrita/origem de contadores incluem seus índices/triggers/FKs. Na 0017, o guard adicional de jobs atua em UPDATE OF status, enquanto initial apenas insere staged: sua presença é pinada, mas não há efeito de control_state nessa operação. Atualizações posteriores de status e a publicação0017 seguem os caminhos já revisados, ainda integrais quando seu pin específico não reconhece0017.

Além da prova compacta auditada de campanha/aprovação, initial comprova intenção/auditoria/ator/tenant/configuração, janela/diagnóstico, ausência global de header e UNIQUE materialization_id, certificado, tentativa por intenção e por tenant/campanha, jobs da campanha/modo, contador de intenção e scope. O contador da campanha pode estar ausente ou ser uma linha zero autenticada; isso não é normalizado, pois os deltas são distintos. A finalidade é ausente ou corresponde exatamente à revisão/tenant/campanha. IDs/tokens dos jobs são criados antes da prova, presos à decisão e repetidos após reserve; todas as unicidades/ausências e vínculos de contato, membro, epoch e supressão continuam comprovados.

**A revisão histórica continua fisicamente lida e autenticada integralmente** em cada batch admitido, incluindo a finalidade que o guard de INSERT em intake_revision_purpose consulta no payload. A FK e uma simples leitura de ID não substituem essa prova. Isso ainda custa O(N) no tamanho da linha histórica; não se afirma eliminação de todo custo linear ou AC9.

Writer fixo insere scope, header, tentativa, mapping opcional, jobs staged e dois vínculos, atualiza header, insere/progride certificado e remove scope. Cada statement exige changes=1. O oracle tipado distingue todos os OLD/NEW e inserts, inclusive criação inicial de counter, contador prévio zero, quota que permanece inalterada enquanto invisível, mapping existente/ausente e certificados. O scope precisa terminar ausente; erro posterior à reserva permanece incerto para reconciliação. Sem callbacks, SQL ou flags de admissão fornecidos por requisição.

## Verificação

- **4/4 Node22/Linux** em `stage-initial-fastpath-v2.test.mjs` na primeira rodada: pin0016/17 e recusa de trigger extra/fixture parcial; initial e publicação normal nos dois schemas; leitura física do parent antes/depois de reserve sem integrity_check no hot path; lost-confirm/recovery sem duplicar tentativa ou três jobs, que permanecem invisíveis/cota0 até publicar.
- **11/11 Node22/Linux**: quatro combinações de finalidade prévia e contador zero/ausente, comparação do oracle contra linhas de negócio reais, rollback/decisão consumida e rebuild independente, mais sete regressões de publicação próprias/QA. Os testes não leem nem alteram internals de captura/ledger.
- **2/2 Node22/Linux** adicionais: supervisor revogado durante reproof após reserva impede todos os writes iniciais; tentativa automática histórica legítima impede nova decisão sem criar jobs.
- Lint/typecheck PASS; package coordinator19/19 PASS. Logs `/tmp/posta-initial-{first,transitions,refusal,lint-final,typecheck,package}.log`. Nenhum ensaio AWS/envio.

O teste de contador zero prepara uma linha derivada historicamente válida antes da migração/gênese; a auditoria integral verifica sua equivalência com jobs vazios. O teste de finalidade prévia usa o INSERT normal com guard de payload. Rollback e retry ocorrem sem reserva remota no teste de domínio; a prova operacional de confirmação perdida é caso separado, que reconcilia antes de retomar.

## Benchmark e próximos gates

Harness ganhou opção exclusiva `--reviewed-initial-0017`; default e perfil0016 foram preservados. Comparação usa mesma cópia readonly e workload3/129, alterando somente executor temporário do controle para fazer initial conservar auditorias completas. Schema, writer fixo, demais fases e entradas permanecem iguais. Os transportes de autoridade/supervisor são fixtures e aplicação/coordenador compartilham processo; resultados não representam implantação produtiva. Sondas serão reportadas pelos status observados, sem confundir flags históricas do harness com disponibilidade real.

Ambos os processos históricos terminaram exit0; resultados e correção metodológica abaixo. QA independente initial/harness concluiu18 casos PASS; a suíte npmtest geral convergida continua pendente, coordenada pelo parent. Nenhuma alegação de AC9,10k/15k ou prontidão de envio. A próxima barreira inclui prova compacta apropriada para o parent histórico e compatibilidade do batch/publicação com0017, sem retirada de guardas.

## File List

`scripts/compile-stage-initial-schema.mjs`; `server/intake/stage-initial-{schema-compiled,schema-v2,write-v2,delta-v2}.mjs`; blocos initial em `server/intake/{schedule-materialization-v2,main-checkpoint-v2-gateway,async-commit-executor-engine}.mjs`; `tests/stage-initial-{fastpath,transition}-v2.test.mjs`; opção0017 em `tests/bench/schedule-compact-http-{child,workload}.mjs`; este relatório, hashes e artefatos da comparação; bloco próprio da Story1.2.


## Comparação histórica0017 — protocoloV1

| Destinatários | Initial integral | Initial com prova | Variação total | Maior pausa |
| --- | ---: | ---: | ---: | --- |
| 3 | 15,570s | 15,597s | +0,17% | 2,351s → 2,346s |
| 129 | 133,377s | 132,097s | −0,96% | 36,925s → 32,197s |

O ganho total é pequeno e não estabelece melhoria estatística; a maior pausa caiu12,80%, mas continua elevada. Sessão p95 observado58,784→55,343s, inspeção58,547→55,109s. Cada rota teve somente5amostras em129 (6em3), logo p95 equivale ao máximo. Heartbeat teve61amostras emambos, p95 **piorou**10,760→12,886s. Os dois modos terminaram head7/sete reservas em129 e head5/cinco reservas em3, sem timeout/falha. **AC9 não aprovado.**

Node22.23.5/Linux arm64, Docker imagem7c400d78797d8cbe3f6bb21d2227b86af4cd24b0014cc9f62ff989cc16de988e, rede none/128pids/3GiB, fontes/dependências readonly. Snapshot1278arquivos, conferência de hash antes/depois da cópia; comando `node tests/bench/schedule-compact-http-workload.mjs --reviewed-initial-0017 3 129`. Controle56327 e after60293 terminal0. Overlay do controle conserva apenas initial na auditoria integral; modelo/writer/headers, batch/publicação0017 e demais fases iguais. Uma rodada por modo, sem ensaio pesado concorrente do time; processos ociosos do host permanecem. Inputs comerciais iguais, UUID/timestamps novos, elapsed inclui preparação. Sondas emgrupo seguido de1s, não taxa fixa de chegadas.

### Limite identificado e harness corrigido

As respostas históricas foram sessão200, inspeção404, token inexistente404, webhook503 e suposta fila503. **O GET histórico `/api/campaigns/campaign/queue` não é a rota atual de relatório**: seus503 eram fallback de roteamento e NÃO demonstram disponibilidade ou indisponibilidade do controle real. Inspeção usa UUID inexistente, descadastro usa token inexistente e webhook usa corpo vazio sem canal de ingresso configurado; medem esses caminhos, não efeitos válidos de descadastro/SNS. Os resultados históricos são preservados, não substituídos pela correção.

O harness agora declara `POSTA_COMPACT_HTTP_WORKLOAD_V2`, usa GET `/api/campaigns/campaign/report` e, no perfil0017, POST pause/resume/cancel em três campanhas distintas da agendada, sem jobs e sendMode local, já nos estados solicitados. Os UUIDs são estáveis por cenário. A revisão QA identificou que uma rodada posterior pode ser a primeira resposta bem-sucedida após503/timeout; por isso controlReplay foi removido. Cada operação registra controlAttempt/retryAttempt, priorHttpSuccessObserved, httpSuccessObserved e retryAfterObservedSuccess. Sucesso HTTP exige200 com leitura completa do corpo; uma falha de leitura não é resumida como200. Esses campos descrevem observações HTTP, não auditoria de journal nem inferência de commit após resposta perdida. O helper conta commits confirmados de scheduler separadamente dos controles/cleanup e o monitor exige o head correspondente, evitando falso término por operações extras. Defaults da fixture produtiva de teste permanecem intactos.

**Teste funcional corrigido1/1 Node22 PASS**: HTTP real→FD7→executor respondeu200 no relatório e nos três POSTs, inclusive replay; campanha agendada permaneceu byte a byte intacta, zero jobs/header e três resultados de controle. Teste sem diagnóstico de provedor ou scheduler automático, nenhum envio. Lint/typecheck após ajuste PASS. Nova comparaçãoV2 concluída após QA; os resultados e limites estão em `stage-initial-http-v2-20261203.md`.

Artefatos históricos: `stage-initial-http-{control,after}-20261203.{jsonl,stderr}`, `stage-initial-http-20261203.json`, manifestos `stage-initial-http-20261203-{source-hashes,control-manifest}.json` e cópia dos dois scripts históricos `stage-initial-http-historical-{child,workload}-20261203.mjs.txt`. Fontes finais para QA: `stage-initial-fastpath-v2-20261203-hashes.json`. Arquivos adicionais do harness: `tests/helpers/schedule-benchmark-probes.mjs`, opção/contagem da fixture `operational-main-v3-fixture.mjs`, `tests/schedule-benchmark-probes.test.mjs`. Nenhum processo deste recorte permanece ativo.

**Correção metodológica QA:** quatro testes Node22 PASS em `tests/control-probe-observation.test.mjs` cobrem503→200, timeout→200,200combodyinterrompido→200, isolamento porUUID e erro depois de sucesso observado. Lint/typecheck PASS. Helper `tests/bench/control-probe-observation.mjs` usado diretamente pelo driver; nenhuma fonte produtiva/fixture alterada nesta correção.
