# Solicitação de produção SES — aprovada em 13/10/2026

> Documento histórico do pedido aprovado em 13/10, reconciliado em 19/10/2026. Não há nova solicitação a submeter. O texto preparatório abaixo foi mantido como histórico; depois houve [teste restrito entregue](importacao-e-teste-20261013.md). Consulte o [estado consolidado](estado-do-projeto.md).

Estado: **enviada e aprovada em 13/10/2026, após autorização direta do proprietário; revisão AWS GRANTED**. A consulta de 13/10 confirmou produção habilitada, cota de 50.000 destinatários/24h e taxa de 14 por segundo. As campanhas da base permaneceram desabilitadas no registro; um teste separado foi autorizado e entregue depois. A aprovação não comprova consentimento de uma base nem autoriza disparar campanhas.

## Dados confirmados

- Conta Rhcursos: 620444453976; região us-east-2 (Ohio).
- Remetente escolhido: pedro@rhcursos.com.br.
- Identidade rhcursos.com.br verificada; DKIM SUCCESS, com assinaturas habilitadas.
- A aplicação hospedada consulta o SES com a role temporária da EC2. `https://posta.rhcursos.com.br` foi publicada em 13/10/2026, com HTTPS e login obrigatório.
- Após a aprovação, a conta saiu do sandbox: 50.000 destinatários por 24 horas e taxa de 14 por segundo. Na consulta realizada após a aprovação, o consumo permanecia em zero.

## Informações declaradas e parâmetros do pedido

Meta informada pelo proprietário: “Quero ter até 15 mil para enviar em todas as categorias”. Registramos a capacidade desejada de até **15.000 envios no total**, distribuídos entre categorias. Isso não declara uma frequência diária de campanhas nem 15 mil envios por categoria.

Origem e inscrição, segundo declaração do proprietário: **“Eles se cadastram para receber, são clientes/alunos.”** O texto do pedido descreve clientes e alunos que se cadastram voluntariamente para receber divulgações. Nenhuma base real foi importada ou auditada nesta etapa.

Complemento de 13/10: os canais informados são **formulário do site e inscrição no curso**. O proprietário ainda não definiu a frequência. Pedidos e respostas dos clientes serão recebidos na caixa de email habitual; não foi solicitado um módulo de recebimento na Posta. O link específico do formulário e seus registros de autorização ainda não foram auditados.

Como a cota SES se aplica aos destinatários em uma janela móvel de 24 horas, a proposta técnica original era solicitar capacidade de pelo menos **15.000 destinatários por 24 horas**, compartilhada entre as categorias, para comportar uma campanha desse tamanho. Esse valor era uma meta de capacidade, não volume diário observado. O pedido foi submetido sem inventar frequência; a cota aprovada depois foi de 50.000/24h. [Regras de cota SES](https://docs.aws.amazon.com/ses/latest/dg/manage-sending-quotas.html).

| Campo | Situação |
| --- | --- |
| Categoria | Marketing, confirmado pelo proprietário |
| Finalidade e exemplos de conteúdo | Proposta para revisão: divulgação de cursos, treinamentos e conteúdos relacionados às atividades da RH Cursos |
| Site público da empresa | https://www.rhcursos.com.br/ — homepage respondeu HTTP 200 em 12/10/2026; título Cursos e Treinamentos para Setor Público e Privado / RH Cursos |
| Origem dos contatos | Clientes/alunos que se cadastram para receber, segundo o proprietário |
| Como a pessoa autoriza receber campanhas | Proprietário informou formulário do site e inscrição no curso para receber comunicações; preservar a evidência de autorização antes de importar |
| Volume médio por dia | Não informado; não confundir capacidade desejada com previsão diária |
| Capacidade solicitada | Meta original de 15.000 no total entre categorias; consulta após aprovação registrou 50.000 destinatários/24h |
| Frequência por contato | Ainda não definida pelo proprietário; o pedido descreve início de piloto com teste e campanhas pequenas, sem inventar frequência |

## Texto técnico preparatório — anterior ao teste de entrega

Usaremos a Posta com remetente fixo pedro@rhcursos.com.br e domínio autenticado por DKIM. A aplicação mantém a base de contatos, registros de consentimento, cancelamento de inscrição individual e supressões persistentes. O backend gera o conteúdo das campanhas e controla uma fila com destinatários elegíveis.

Segundo o responsável, os contatos são clientes/alunos que se cadastram para receber divulgações no formulário do site e na inscrição no curso. Pretendemos enviar email marketing segmentado por categoria, com capacidade total desejada de até 15 mil destinatários para uma campanha que reúna todas as categorias. A frequência ainda não foi definida; o piloto começará por um teste aprovado e campanhas pequenas revisadas. Essa ausência de calendário está explícita no pedido. Respostas e pedidos ficam na caixa de email habitual.

Site da empresa: https://www.rhcursos.com.br/. A finalidade proposta é divulgar cursos e treinamentos e compartilhar conteúdos relacionados às atividades da RH Cursos. O site foi consultado somente para conferir a URL pública e o contexto da empresa; isso não comprova a origem ou inscrição de qualquer contato.

O software implementa processamento de notificações SNS assinadas de entrega, devoluções e reclamações. Devoluções permanentes e reclamações incluem o destinatário na supressão, inclusive após reimportação. Esse fluxo passou em testes controlados. Em 13/10/2026, o endpoint HTTPS recebeu uma confirmação SNS assinada e validada; a assinatura foi confirmada pelo operador e o diagnóstico com a role EC2 confirmou a conexão SES/SNS. Ainda não houve envio real, portanto não declaramos validação de um evento de entrega real.

Antes de qualquer campanha, verificaremos os links de cancelamento e executaremos um teste autorizado. Hospedagem HTTPS e assinatura SNS estão configuradas. Os envios permanecem desabilitados durante essa preparação; o teste ponta a ponta continua pendente.

## Submissão e aprovação concluídas

Payload submetido em [ses-production-request.json](../infra/aws/ses-production-request.json), com categoria Marketing, site RH Cursos, contato pedro@rhcursos.com.br e inglês para a resposta AWS (as opções documentadas são inglês e japonês). O texto declara frequência ainda não definida e validação de entrega real pendente. A chamada `PutAccountDetails` retornou sucesso e a revisão inicialmente apareceu como **PENDING**. A consulta posterior confirmou **GRANTED** e `ProductionAccessEnabled=true`. [Submissão](evidence/ses-production-request-submission.json), [estado observado após aprovação](evidence/ses-production-request-current.json).

A AWS exige declarar que os destinatários solicitaram os emails e que existe processo para tratar devoluções/reclamações. O proprietário autorizou este conteúdo e sua submissão. A frequência não é um campo obrigatório separado do pedido inicial e continua em definição para o piloto. A cota passou de 200/24h e um por segundo para 50.000/24h e 14 por segundo. Esses são limites SES; não comprovam desempenho da aplicação ou aprovação para enviar a qualquer base.

Referência: [Solicitar saída do sandbox SES](https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html).

## Capacidade inicial e duração de uma campanha

O worker atual processa no máximo um envio SES a cada ciclo de dois segundos. Uma campanha hipotética de 15.000 destinatários elegíveis tem estimativa idealizada de cerca de 8h20 nesse ritmo, além do tempo de rede e eventuais interrupções. Isso é cálculo da configuração atual, não resultado de um teste com 15.000 envios. A cota SES aprovada comporta a capacidade desejada, mas o worker não foi acelerado para a taxa máxima de 14 por segundo. O teste de entrega restrito já foi realizado. Antes de campanha para a base, confirmar endereço físico, descadastro, consentimento, público e autorização específica; consultar as pendências consolidadas.
