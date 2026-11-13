# Orçamento da Posta na AWS

> Estimativa histórica com preços consultados em 12/10/2026 e aprovação de implantação de 13/10. A revisão documental de 19/10 não atualizou preços nem consultou faturamento. Houve posteriormente um teste restrito entregue; veja o [estado consolidado](estado-do-projeto.md).

Preparado em **12/10/2026**, região **us-east-2 (Ohio)**. Destino: **posta.rhcursos.com.br**. Remetente: **pedro@rhcursos.com.br**. **Implantação e referência de US$ 35/mês autorizadas em 13/10/2026; recursos provisionados e cobrança iniciada.** DNS, HTTPS e assinatura SNS concluídos na implantação inicial. O teste restrito entregue posteriormente está documentado separadamente. [Autorização](evidence/aws-approval-20261013.json), [execução](implantacao-20261013.md).

## Proposta para iniciar

Servidor persistente com banco e fila, HTTPS, backups privados e notificações de entrega/devolução/reclamação. Recomenda-se uma referência operacional de **US$ 35/mês antes de impostos e câmbio** para o cenário inicial de até 60 mil destinatários enviados no mês, dentro das premissas abaixo. Essa referência não impõe um bloqueio automático na fatura AWS. Um alerta de orçamento, se configurado, também não interrompe os serviços.

A meta informada pelo proprietário foi capacidade de até **15 mil envios entre categorias**. Os cenários mensais abaixo são simulações para comparar custos; não representam uma frequência de campanhas já declarada ou aprovada.

| Uso hipotético | Destinatários/mês | SES | Dados de email provisionados | SNS e seu tráfego | Infraestrutura e provisões | Total estimado/mês |
|---|---:|---:|---:|---:|---:|---:|
| Uma campanha de 15 mil | 15.000 | US$ 2,40 | US$ 0,09 | US$ 0,20 | US$ 19,85 | **US$ 22,53** |
| Quatro campanhas de 15 mil | 60.000 | US$ 9,60 | US$ 0,34 | US$ 0,79 | US$ 19,85 | **US$ 30,58** |
| 15 mil por dia durante 30 dias | 450.000 | US$ 72,00 | US$ 2,57 | US$ 5,93 | US$ 19,85 | **US$ 100,36** |

O cenário de 450 mil é apenas uma simulação tarifária. O host proposto não foi validado para essa carga sustentada ou para o crescimento correspondente do histórico. Antes de adotar esse volume, revisar disco, retenção, backups e carga real; o custo pode ser maior. Valores da tabela são arredondados individualmente; o total usa os componentes sem arredondamento.

## Componentes do custo

| Componente | Tarifa pública | Premissa mensal | Custo calculado |
|---|---:|---|---:|
| EC2 Linux t4g.small, sob demanda | US$ 0,0168/h | 730 horas | US$ 12,264 |
| EBS gp3 criptografado | US$ 0,08/GiB-mês | 20 GiB, IOPS/throughput incluídos | US$ 1,60 |
| Um IPv4 público | US$ 0,005/h | 730 horas | US$ 3,65 |
| Chave KMS própria | US$ 1/versão-mês | Primeira versão | US$ 1,00 |
| Solicitações KMS simétricas | US$ 0,03/10 mil | 17.520 operações estimadas | US$ 0,05256 |
| S3 Standard | US$ 0,023/GiB-mês | 32 cópias de 0,5 GiB + 0,1 GiB de releases | US$ 0,3703 |
| S3 PUT/GET | US$ 0,005/mil PUT e US$ 0,004/10 mil GET | 2.500 PUT e 100 GET | US$ 0,01254 |
| Saída para internet | US$ 0,09/GiB na primeira faixa paga | Provisão de 10 GiB | US$ 0,90 |
| **Base e provisões** | | | **US$ 19,8494** |

O SES da conta foi consultado ao vivo e retornou **ESSENTIALS**: **US$ 0,16 por mil destinatários**, na faixa usada por esta proposta. Não foi alterado o plano. [Consulta da conta](evidence/ses-pricing-current.json), [preços oficiais SES](https://aws.amazon.com/ses/pricing/).

Para email, a simulação reserva 50 KiB de dados por destinatário a US$ 0,12/GB. Não há anexos planejados; essa provisão conservadora não afirma que todo o tamanho do HTML será faturado como anexo. Usamos 1 GiB = 2³⁰ bytes nas conversões; a medição final é feita pela AWS.

Para SNS, reservamos dois eventos por destinatário, cada um de até 64 KiB, uma assinatura HTTPS e nenhuma repetição: US$ 0,50/milhão de publicações e US$ 0,06/100 mil entregas HTTPS. DELIVERY, BOUNCE e COMPLAINT são os tipos configurados; dois eventos é uma premissa de orçamento, não o comportamento obrigatório de cada email. Eventos maiores ou repetidos aumentam a cobrança. O endpoint usa proxy Cloudflare, portanto também provisionamos saída de dados SNS à internet a US$ 0,09/GiB, com dois eventos de 64 KiB por destinatário. A coluna SNS soma publicação, entrega e essa provisão de tráfego.

A fórmula KMS do SNS usa 730 horas, reuso de chave de 300 segundos e um publicador SES: `730 × 3600 ÷ 300 × 2 = 17520` operações. Trata-se de estimativa; o funcionamento distribuído do SNS pode gerar operações adicionais. A rotação anual pode acrescentar versões pagas da chave no futuro. [Fórmula oficial](https://docs.aws.amazon.com/sns/latest/dg/sns-key-management.html), [preços KMS](https://aws.amazon.com/kms/pricing/).

Nenhuma franquia gratuita ou crédito foi abatido. A AWS tem franquias compartilhadas entre serviços/regiões; não conferimos o saldo disponível nesta conta. DNS Cloudflare já utilizado, Caddy e certificado automatizado não exigem contratação adicional neste desenho. Não são propostos NAT Gateway, balanceador, RDS, IP dedicado de email ou upgrade de plano SES.

## Premissas que precisam ser acompanhadas

- O tamanho de 0,5 GiB por backup é uma hipótese inicial, não uma medição da base real. A fila guarda HTML por destinatário; campanhas e histórico fazem o banco crescer. Não existe expurgo automático desse histórico nesta versão. Medir banco e espaço livre após os primeiros testes; aumentar disco ou revisar retenção antes de esgotá-lo. A proposta não garante esse tamanho indefinidamente.
- Backups atuais expiram após 30 dias; versões antigas expiram um dia depois de se tornarem não atuais, e marcadores vazios são removidos. Provisionamos 32 cópias; a remoção S3 é assíncrona e não garante um limite exato de cópias. Não manter 30 dias adicionais de versões antigas. Releases antigos exigem limpeza operacional.
- Cópias locais são removidas após sete dias, na execução diária seguinte. O espaço do sistema, imagens, WAL, logs e backups compartilha o disco de 20 GiB.
- A provisão fixa de 10 GiB é para saída da aplicação à internet; pode ser superada por acesso, downloads ou restaurações. A saída SNS pela Cloudflare é provisionada separadamente por destinatário. Não presumimos a gratuidade de transferência direta SNS/EC2, porque existe esse proxy intermediário. Backups permanecem no S3 da mesma região. A provisão S3 inclui operações multipart dos uploads, além de operações de controle.
- Impostos, câmbio, despesas AWS já existentes, suporte pago, novos add-ons, recursos retidos após remoção de stack, maiores arquivos e picos de uso ficam fora destes valores. Não é uma cotação da fatura integral da conta.
- Instância única, sem alta disponibilidade. Testes locais não comprovam desempenho, recuperação ou entrega na AWS.

## Recursos implantados após aprovação

O [template do host](../infra/aws/posta-host.json) contém oito recursos: bucket S3 privado e sua política TLS; role EC2 e instance profile; security group; EC2 t4g.small com disco gp3 criptografado de 20 GiB; Elastic IP e sua associação. A role recebe credenciais temporárias, SSM e permissões limitadas ao remetente e aos arquivos da Posta. Não usa chaves estáticas.

O [template de eventos](../infra/aws/posta-events.json) contém seis recursos: chave KMS, alias, tópico SNS criptografado e sua política, configuration set SES `posta-marketing` e destino de eventos. Publicação SES fica restrita à conta e ao ARN do configuration set. A assinatura HTTPS foi adicionada e confirmada separadamente após o endpoint público funcionar. [Política recomendada pela AWS](https://docs.aws.amazon.com/ses/latest/dg/event-publishing-add-event-destination-sns.html).

Registro DNS `posta` publicado, HTTPS conferido, somente o banco proprietário instalado, backup com integridade verificada e assinatura SNS conectada. O pedido SES teve autorização própria e foi aprovado pela AWS em 13/10/2026. O envio pela Posta continua desabilitado; a aprovação da hospedagem e do acesso SES não autoriza disparar campanhas.

**Execução:** VPC, sub-rede, rota e cotas conferidas pelo operador autorizado antes da criação. Os dois templates passaram no cfn-lint de Ohio e no cfn-guard 3.2.1, instalado com autorização, nas regras AWS selecionadas e nas restrições adicionais da Posta. Change sets e validação AWS passaram; stacks `posta-host` e `posta-events` foram implantadas. Login proprietário e produção SES conferidos. Pendências atuais: preencher o endereço físico e autorizar e validar um teste de entrega, incluindo o descadastro real. [Validação local](evidence/aws-guard-validation.json), [execução](implantacao-20261013.md).

## Reprodução e fontes

O cálculo usa Python Decimal, sem somar valores arredondados. Execute `python3 scripts/estimate-aws-cost.py`. [Resultado completo](evidence/aws-full-cost.json), [tarifas e SKUs com fonte/data](evidence/aws-pricing-rates.json). Os arquivos de preços públicos foram consultados em 12/10/2026, sem consulta paga ao Cost Explorer.

Fontes: [EC2 Ohio](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonEC2/current/us-east-2/index.csv), [S3 Ohio](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonS3/current/us-east-2/index.json), [IPv4 Ohio](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonVPC/current/us-east-2/index.json), [SNS Ohio](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonSNS/current/us-east-2/index.json), [KMS Ohio](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/awskms/current/us-east-2/index.json), [transferência Ohio](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AWSDataTransfer/current/us-east-2/index.json), [transferência EC2](https://aws.amazon.com/ec2/pricing/on-demand/), [transferência SNS](https://aws.amazon.com/sns/pricing/).
