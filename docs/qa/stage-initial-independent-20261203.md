# Initial V2 e harness de observação — QA independente, 03/12/2026

**Resultado: 18 casos dirigidos PASS.** Três casos novos são próprios do QA. Um defeito metodológico no harness foi encontrado, corrigido pelo responsável e revalidado; nenhum defeito produtivo de initial foi confirmado. Não há aceite de AC9 ou produção.

## Achado encerrado no harness

O driver marcava `controlReplay` com `round > 0`. Após503, timeout ou corpo interrompido, uma tentativa posterior podia ser a primeira resposta200 completa, mas recebia rótulo de replay. Isso comprometia a interpretação da medição, sem alterar a execução do scheduler.

O responsável removeu `controlReplay` e criou observação por operationId com número de tentativa, indicação de retry, sucesso HTTP anterior observado e sucesso completo da resposta atual. Uma resposta200 com falha de leitura não estabelece sucesso. Os campos não alegam auditar journal nem descobrir se uma resposta perdida havia confirmado remotamente. O resumo prioriza erro de leitura sobre status200 parcial.

Teste próprio faz **HTTP real**503 → 200 com corpo interrompido → 200 completo → 200 completo. Só a última tentativa observa sucesso anterior; outra operationId começa independente. O teste e quatro casos do autor passaram. Não foi executado benchmark para reproduzir esse defeito, e os resultados históricos permanecem históricos.

## Evidências executadas

- `/tmp/posta-qa-initial-collisions-final.log`: **2/2 Node22/Linux PASS, 4,240 s**, novos casos de colisão de ID e token entre campanhas.
- `/tmp/posta-qa-initial-regressions.log`: **11/11 Node22/Linux PASS, 57,168 s**, initial normal0016/17, pin compilado, parent antes/depois da reserva, confirmação perdida/recovery, revogação de supervisor, combinações de mapping/counter, tentativa histórica e probes HTTP/FD7 reais.
- `/tmp/posta-qa-control-observation-final.log`: **5/5 Node22/Linux PASS, 0,193 s**, teste HTTP próprio e quatro casos do novo classificador.
- Biome: **2 arquivos próprios PASS**, sem alterações automáticas.

Container Node22.23.5-bookworm, rede externa desabilitada, fontes readonly, concorrência1. Não foram repetidas suites gerais nem benchmark longo; gates gerais seguem com a coordenação. A primeira versão do teste próprio tinha um fechamento `};` ausente e falhou na análise sintática antes de executar qualquer caso. Corrigido somente o teste; evidência válida é o log final. Nenhuma ação anteriormente bloqueada pela revisão automática foi repetida ou adaptada.

## Provas independentes novas

Em fixture com migrações reais até0017, backfill compacto e gateway, a decisão initial recebe IDs e tokens antes de suas provas. O teste conserva a mesma decisão entre transações e confirma o mesmo oracle. Uma inserção normal de job histórico `failed/local`, de outra campanha já existente, ocupa separadamente o ID ou token planejado. A mutação passa pelo gateway normal; nenhuma leitura/escrita do ledger de captura é feita.

A reproof da decisão antiga falha como `job_conflict`, antes de criar header ou tentativa. Uma nova decisão, ainda sem reserva remota nesse teste de domínio, escolhe IDs/tokens diferentes; initial insere somente seu destinatário. A raiz incremental coincide com rebuild, os contadores auditam, o job legado permanece visível e o novo job fica invisível com quota0. Isso não autoriza gerar nova decisão depois de uma reserva remota incerta; esse caso é testado separadamente pelo fluxo operacional de recovery.

## Revisão e regressões

Initial exige ausência global de header por intenção e materializationId, certificado, tentativa por intenção/campanha, jobs da campanha/modo, contador de intenção e scope; contador de campanha ausente difere de uma linha zero. Mapping existente precisa corresponder a tenant/campanha/revisão/finalidade. IDs/tokens e ausências nas relações únicas são reprovados sob a decisão original. O parent histórico é lido fisicamente por inteiro, incluindo payload/finalidade, antes/depois de reserve. Não se substitui essa leitura pela presença de FK.

Dois pins explícitos das migrações0016/17 cobrem as12 tabelas de escrita/origem de contadores com seus índices/triggers/FKs. Não são aceitas versões por intervalo; fixture parcial ou trigger adicional recusam a seleção. O guard0017 de UPDATE status não cria efeito novo para INSERT staged. Oracle/writer fixos distinguem mapping opcional, counter ausente/zero, quota invisível e progressão de certificado. Os quatro testes de combinação, rollback/decisão consumida e comparação de linhas normais com rebuild foram repetidos.

Fluxo operacional repetido: nos dois schemas, initial lê parent antes/depois de reserve e não executa integrity_check no caminho otimizado; publicação/reabertura mantém quantidade exata de jobs e vínculos. Perda da confirmação fecha o contexto, recusa nova reserva e reconcilia o mesmo journal com três jobs, uma tentativa e quota0 enquanto invisíveis. Revogação durante reproof após reserva impede todos os writes iniciais. Nenhum desses transportes de autoridade/supervisor de laboratório prova identidade remota ou disponibilidade systemd sob carga.

## Harness V2 e limites

Conferidas as rotas reais `/report` e POST pause/resume/cancel. Os controles usam três campanhas sintéticas distintas da agendada, sem jobs e em modo local, já no estado pedido. O teste HTTP→FD7→executor retorna200, repete os UUIDs e confirma resultados estáveis; bytes da campanha agendada, jobs e headers permanecem intactos. Não equivale a controle sobre uma fila real com destinatários ou envio SES.

A fixture conta commits confirmados de scheduler separados dos controles/cleanup. O monitor compara o número esperado de etapas do scheduler e o head com todos os commits confirmados, evitando declarar conclusão somente porque controles aumentaram o head. Probes são disparados em grupo com pausa, não taxa fixa de chegadas. Inspeção por UUID ausente, token inexistente e webhook vazio continuam medindo somente seus próprios caminhos. Não usar os antigos503 de `/queue` como evidência do relatório atual.

Os **17 hashes** finais do handoff coincidiram após a correção do driver/helper. O manifesto independente registra fontes e logs. Nenhuma fonte produtiva foi alterada por QA.

Initial ainda lê o payload histórico O(N); batch/publicação0017 podem conservar auditorias integrais. Nenhuma comparação V2 nova foi executada pelo QA. As medições históricas não sustentam p95 populacional nem metas10k/15k, disponibilidade do watchdog ou AC9. O harness corrigido está funcionalmente revisado para uma próxima medição controlada sob coordenação; isso não garante resultado de desempenho.

File List QA: `tests/qa-stage-initial-v2.test.mjs`, `tests/qa-control-probe-observation.test.mjs`, este relatório e `stage-initial-independent-20261203-hashes.json`.
