# ADR-002 — Finalidade e janela da aprovação de campanha

- **Estado:** decisão arquitetural local para especificação das Stories 1.1 e 1.2
- **Data:** 2026-11-03
- **Responsável:** @architect
- **Fontes:** [Arquitetura INV-01, INV-02 e INV-04](../posta-core-parity-architecture.md#5-invariantes-do-sistema-alvo); [PRD FR-001–FR-009, NFR-002 e CON-001–006](../../product/posta-core-parity-prd.md#7-requisitos-funcionais); [Story 1.1](../../stories/1.1.story.md); [Story 1.2](../../stories/1.2.story.md); [validação PO NO-GO](../../../.ai/story-1.1-validation-20261103.json).

## Contexto e decisão

A aprovação deve vincular versão imutável, audiência, finalidade e janela de execução; a ausência ou expiração deve bloquear o uso real. O draft da 1.1 não especificava origem ou fronteiras desses dados. Para o piloto, **o proprietário autenticado informa a finalidade da campanha e os dois limites da janela**, e aprova explicitamente uma revisão que os contém. O sistema não escolhe prazo padrão nem deriva autorização de uma data previamente agendada. A aprovação continua distinta de autorização específica de envio, configuração do provedor, habilitação administrativa e agendamento.

## Contrato da revisão e aprovação — Story 1.1

1. A entrada identifica uma finalidade textual não vazia, apresentada sem ambiguidade ao aprovador, e `windowStart` e `windowEnd` como instantes explícitos. API/CLI aceitam datas com `Z` ou offset numérico explícito e rejeitam datas inválidas ou sem offset. Normalizam instantes para UTC antes de persistência e cálculo da identidade; a interface deve mostrar o instante efetivo e o fuso/offset de entrada. Não inferir fuso a partir do servidor ou navegador.
2. A janela é o intervalo **semifechado** `[windowStart, windowEnd)`: início inclusivo, fim exclusivo. Exigir `windowStart < windowEnd` e, ao aprovar, `windowEnd > agora`. O início pode estar no passado; isso não autoriza retroativamente qualquer envio. Não há duração fixa, fim implícito ou renovação automática.
3. A revisão persistida vincula o valor exato da finalidade validada, os limites UTC, versão/conteúdo, remetente, identidade e contagens da audiência, exclusões e checks. Definir e documentar uma única serialização canônica versionada e determinística; o valor apresentado e o valor vinculado devem coincidir. Não reduzir finalidade a um rótulo genérico nem transformar o texto de forma que duas finalidades distintas resultem na mesma identidade.
4. A aprovação vincula imutavelmente a identidade da revisão e seu conteúdo, ator autenticado do tenant e instante UTC do servidor. Toda alteração da finalidade ou de qualquer limite cria revisão/identidade distinta e invalida a aprovação anterior; não editar aprovação ou snapshot aprovado. Conteúdo, remetente, público, exclusões e elegibilidade mantêm as regras de invalidação da 1.1.
5. `now` é obtido no backend no momento da operação, não é fornecido pelo cliente. Usar relógio controlável apenas por injeção em testes; manter precisão e comparação consistentes entre persistência e avaliação. Ausência, valor inválido, relógio não confiável, aprovação expirada ou divergência de identidade deve resultar em recusa explicável e auditável. Duas aprovações concorrentes da mesma revisão são atômicas, idempotentes ou conflitantes conforme o contrato da story; nenhuma pode aprovar uma revisão alterada simultaneamente.
6. Estados de revisão, aprovação, invalidação e expiração são inspecionáveis por API/CLI com motivo e tenant derivados de contexto autorizado. Expiração é determinada pelo relógio (`agora >= windowEnd`), mesmo que nenhum processo de limpeza tenha alterado registros. Preservar histórico; não colocar finalidade sensível, audiência completa, conteúdo ou segredos em logs gerais.

## Agendamento e processamento — Story 1.2

Ao criar uma intenção real, validar atomicamente a aprovação e exigir que o instante normalizado `dueAt` seja futuro e pertença à janela aprovada: `windowStart <= dueAt < windowEnd`. O agendamento pode ser criado antes de `windowStart`, desde que `windowEnd` ainda não tenha expirado e os demais gates estejam satisfeitos. Guardar `dueAt` em UTC e o fuso/offset apresentado, além da identidade da aprovação. Mudar o instante dentro da mesma janela é uma ação auditável sujeita aos controles e idempotência de agenda; mudar a janela ou finalidade exige nova revisão e aprovação. Uma intenção local/simulada permanece distinta e não concede direitos para envio real.

No instante de materializar/liberar a fila real, e novamente **imediatamente antes de cada transmissão**, verificar no backend que `windowStart <= agora < windowEnd`, que a aprovação e a versão/audiência ainda correspondem e que consentimento, supressões, provedor e gates aplicáveis estão válidos. O `dueAt` válido não prolonga a aprovação quando o scheduler atrasa ou o processamento ultrapassa `windowEnd`. Para evitar corrida entre checagem e claim, a verificação de autorização e a aquisição do job devem ser atômicas; o adaptador deve checar o gate temporal imediatamente antes da chamada externa. Se a janela vencer, impedir novas chamadas, conservar pendentes em estado seguro e expor motivo; não alterar aceitos, não criar retry automático e não inferir falha de uma chamada já iniciada. Pausa/retomada não reativam autorização expirada: exige nova revisão/aprovação e reconciliação explícita.

## Casos verificáveis

- Com relógio fixo, rejeitar campo ausente, finalidade vazia, data sem offset, data inválida, limites iguais/invertidos e fim no passado ou igual a `agora`.
- Mesma data com offsets equivalentes produz instantes UTC e identidade idênticos; finalidades diferentes ou alteração de qualquer limite alteram identidade e invalidam a aprovação anterior.
- Agendar `dueAt` em `windowStart` é permitido se for futuro; `dueAt == windowEnd` e horários fora do intervalo são recusados. Antes do início, é possível agendar, mas não transmitir.
- Em `agora == windowStart` uma execução pode passar nos demais gates; em `agora == windowEnd` é recusada. Scheduler atrasado, reinício e retomada após o fim não materializam/liberam novas transmissões com aprovação expirada.
- Edição ou troca de audiência concorrente à aprovação/fila resulta em conflito ou invalidação; duas aprovações da mesma revisão não criam autorizações duplicadas. Tenant estrangeiro é recusado.
- Após aprovação, descadastro/supressão ainda bloqueia o destinatário no momento de transmissão. Chamada ao provedor iniciada antes do vencimento mantém o resultado real ou ambíguo, sem retry automático.
- Nenhum teste de contrato instancia provedor real nem altera `SEND_ENABLED` ou `TEST_SEND_ENABLED`; usar relógio e adaptador controlados e fixture sanitizada.

## Consequências e limites

O proprietário precisa escolher uma janela concreta para cada revisão; não se supõe política de validade comercial ou duração máxima. A precisão de tempo, indisponibilidade de relógio confiável e casos de horário de verão devem ser testados na implementação. Contatos e jobs legados preservam histórico e não ganham aprovação retroativa. A modelagem de tabelas/migração pertence ao @data-engineer; esta ADR fixa contratos e invariantes, não implementação concluída. As Stories 1.1 e 1.2 devem ser refinadas e revalidadas antes do desenvolvimento. Esta decisão não autoriza enviar, habilitar gates, migrar banco operacional, publicar ou contratar serviço.
