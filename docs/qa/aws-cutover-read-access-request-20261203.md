# Pedido de acesso de leitura para completar o inventário Posta

**Proposta para revisão, não aplicada.** Preparada em 03/12/2026 a partir das recusas do inventário das 17:43–17:44 UTC. Solicitar ao administrador da conta `620444453976` a adição da [política candidata](../../infra/aws/candidates/access/posta-cutover-readonly-metadata-policy.json) à role existente `arn:aws:iam::620444453976:role/rhcursos-email-deployer`, com nome sugerido `PostaCutoverReadMetadata`. O perfil local homônimo assume essa role a partir do IAM `rhcursos-deployer-login`; a proposta não altera o usuário, a relação de confiança ou o papel da aplicação.

## Escopo solicitado

| Ação IAM | Resource da política | Consulta e finalidade |
|---|---|---|
| `ec2:DescribeInstances` | `*`, somente região `us-east-2` | Instância `i-088289af2e249c75e`: estado e metadados do host |
| `ssm:DescribeInstanceInformation` | `*`, somente região `us-east-2` | Mesmo ID: registro e PingStatus do agente SSM |
| `ses:GetEmailIdentity` | `arn:aws:ses:us-east-2:620444453976:identity/rhcursos.com.br` | Verificação do domínio/remetente e DKIM |
| `ses:GetConfigurationSetEventDestinations` | `arn:aws:ses:us-east-2:620444453976:configuration-set/posta-marketing` | Destinos e tipos de eventos do configuration set |
| `sns:GetTopicAttributes` | `arn:aws:sns:us-east-2:620444453976:posta-ses-events` | Atributos do tópico, incluindo SignatureVersion |
| `sns:GetSubscriptionAttributes` | Mesmo ARN do tópico | Confirmação e atributos das assinaturas HTTPS e SQS existentes |

Todas as declarações contêm `StringEquals: {"aws:RequestedRegion":"us-east-2"}`. São seis ações explícitas em quatro declarações, sem wildcard em Action.

**Limite de EC2/SSM:** essas duas ações não oferecem restrição por ARN de instância. O `Resource:"*"` é necessário; a condição regional limita a região consultada. O filtro pelo ID fixo é uma restrição do procedimento, não uma fronteira IAM: a permissão também possibilita ler outros metadados de instâncias na região. Não se propõe `ec2:*`, `ssm:*` nem uma política gerenciada ampla. Referências: [EC2](https://docs.aws.amazon.com/service-authorization/latest/reference/list_ec2.html), [Systems Manager](https://docs.aws.amazon.com/service-authorization/latest/reference/list_ssm.html) e [condição RequestedRegion](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_condition-keys.html#condition-keys-requestedregion).

**Escopo de SES/SNS:** SES usa prefixo IAM `ses` inclusive para a API SESv2 e permite os ARNs específicos acima. No SNS, GetSubscriptionAttributes é autorizado pelo recurso tópico; usar o ARN da assinatura como Resource seria incorreto. A concessão cobre atributos de assinaturas desse tópico, não apenas os dois IDs usados pelo procedimento. Referências: [SESv2](https://docs.aws.amazon.com/service-authorization/latest/reference/list_sesv2.html) e [SNS](https://docs.aws.amazon.com/service-authorization/latest/reference/list_sns.html).

## Evidência das recusas

O [inventário atual](aws-inventory-current-20261203.md) foi autenticado por STS como `arn:aws:sts::620444453976:assumed-role/rhcursos-email-deployer/botocore-session-1796319802`; não utilizou root.

| Consulta | Evidência preservada | Resultado observado |
|---|---|---|
| EC2, SSM, SES identidade e destinos, SNS assinatura HTTPS | [inventário JSON](aws-inventory-current-20261203-inventory.json), observado às 17:43:43 UTC | `value:null`, motivo saneado `access_denied`; o coletor não preserva a mensagem bruta dessas recusas |
| SNS GetTopicAttributes | [resposta específica](aws-inventory-current-20261203-sns-topic.json), 17:43:47 UTC | exit254, AuthorizationError, ausência de permissão em política de identidade para a ação no tópico exato |
| SNS GetSubscriptionAttributes da assinatura SQS | [consultas adicionais](aws-inventory-current-20261203-additional.json), 17:44:38 UTC | exit254, AuthorizationError, mesma causa explícita para GetSubscriptionAttributes no tópico exato |

Não se interpreta AccessDenied como ausência de recurso. O diagnóstico explícito de política de identidade foi observado nas duas respostas SNS; para as outras consultas o registro disponível é a classificação saneada, não uma análise de todas as políticas efetivas.

Referências fixas de assinaturas a reconsultar:

- HTTPS: `arn:aws:sns:us-east-2:620444453976:posta-ses-events:cc3abf70-d466-4d4f-8324-992678b91d8c`, endpoint esperado `https://posta.rhcursos.com.br/webhooks/ses`.
- SQS direta: `arn:aws:sns:us-east-2:620444453976:posta-ses-events:643da84d-05f0-49c2-9329-0f9a519b7468`, referência obtida da stack; confirmação SNS ainda desconhecida.

## Aplicação e verificação posteriores

Texto concreto para decisão administrativa: **“Aprovar a adição das seis permissões de leitura do JSON candidato à role rhcursos-email-deployer, restritas à região Ohio e aos recursos especificados, para completar o inventário do Posta?”** Este documento não envia o pedido nem executa sua aplicação. A autorização anterior para login e inventário não foi tratada como autorização de alteração IAM.

Após aplicação administrativa autorizada, confirmar novamente STS/role e repetir `node scripts/posta-aws-inventory.mjs --profile rhcursos-email-deployer`; complementar apenas GetTopicAttributes do tópico fixo e GetSubscriptionAttributes dos dois IDs acima. Registrar respostas saneadas, identidade, horário e hashes. Eventual negativa por SCP, permission boundary, política de sessão/recurso ou deny explícito requer diagnóstico específico; não ampliar automaticamente o acesso.

Este JSON é um **Allow incremental**, não uma permission boundary nem uma declaração de que a role inteira possui somente leitura. As demais permissões efetivas não foram auditadas nesta preparação. Não houve simulação IAM nem aplicação remota; validação local de JSON e escopo não prova autorização efetiva.

## O que fica fora deste pedido

Não solicitar permissões adicionais de SQS, DynamoDB, stacks, alarmes ou Lambda: as consultas de metadados necessárias ao inventário realizado já foram permitidas. Não incluir SendCommand, StartSession, leitura de segredos, ReceiveMessage/DeleteMessage, SNS Publish, SES envio, mudanças IAM, PassRole, deploy ou escrita na autoridade. A inspeção interna do host e futuras ações de implantação precisam de plano e autorização próprios, com comandos/recursos concretos; não estão embutidas nesta política.

Mesmo após preencher essas lacunas, metadados não comprovam seleção MAIN, schema/head, backup, contenção, relógio, isolamento ou barreira de ACK. As duas rotas da [migração 0018](../architecture/nota-migracao-main-v2-0018.md), a recuperação, AC9 e a composição operacional permanecem gates separados. Nenhum ACK ou envio foi liberado.
