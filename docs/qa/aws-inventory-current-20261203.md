# Inventário AWS atual somente leitura — 03/12/2026

**Acesso renovado com a identidade correta; prontidão operacional continua não comprovada.** Observações às 17:43–17:44 UTC (14:43–14:44 Brasília), região `us-east-2`, conta `620444453976`.

O segundo `aws login --profile default`, explicitamente solicitado pelo usuário, concluiu como `arn:aws:iam::620444453976:user/rhcursos-deployer-login`. STS confirmou essa identidade e o perfil de trabalho como `arn:aws:sts::620444453976:assumed-role/rhcursos-email-deployer/botocore-session-1796319802`. Nenhuma consulta de inventário usou root. A tentativa anterior e a recusa de sobrescrita estão preservadas em [registro separado](aws-login-identity-mismatch-20261203.md); o estado expirado das 17:29/17:40 UTC foi superado por estas confirmações atuais, sem apagar a evidência histórica.

## Resultados confirmados

| Área | Observação atual | Limite |
|---|---|---|
| SES da conta | Acesso de produção e sending habilitados; quota 50.000/24h e 14/s | Não comprova remetente, saldo disponível, aprovação ou gates do Posta |
| Stacks host/eventos | `posta-host` UPDATE_COMPLETE e `posta-events` CREATE_COMPLETE; IDs esperados correspondem | Não comprova instância running, SSM Online ou aplicação saudável |
| Autoridade DynamoDB | Stack CREATE_COMPLETE; tabela física esperada ACTIVE, pk/sk, PAY_PER_REQUEST, criptografia e proteção contra exclusão; PITR35dias; contagem aproximada0 | Não prova inicialização, continuidade, registros lógicos ou autoridade operacional |
| Filas | Stack UPDATE_COMPLETE; filas de eventos/falha correspondem; ambas KMS na conta, retenção1.209.600s (14dias), visibility30s; contagens aproximadas visível/em voo/atrasada0 | Sem ReceiveMessage/DeleteMessage; zero pontual não prova consumo ou ausência histórica de perda. Sem redrive de processamento configurado nos atributos retornados |
| Alarmes | Ambos `INSUFFICIENT_DATA`, ações habilitadas e destinos de alarme/dados insuficientes esperados | Motivo: um datapoint desconhecido; não converter em zero/OK nem inferir entrega do alerta |
| Lambda | Listagem completa permitida ao perfil: zero funções com prefixo `posta` | Não exclui nomes fora do prefixo; mediador operacional esperado não foi observado |

Os alarmes registram mudança para dados insuficientes em 30/11: EventAge às09:11:57 e SubscriptionFailure às09:01:02, fuso−03:00; `TreatMissingData=missing`. Não foi investigada causa, acionada mudança de política ou enviado alerta sintético.

## Acesso insuficiente e lacunas atuais

O perfil retornou `access_denied` para EC2 DescribeInstances, SSM DescribeInstanceInformation, SES GetEmailIdentity (`rhcursos.com.br`) e GetConfigurationSetEventDestinations (`posta-marketing`), além da assinatura SNS HTTPS. Consultas adicionais confirmaram explicitamente `AuthorizationError` para SNS GetTopicAttributes e GetSubscriptionAttributes da assinatura direta SQS; as mensagens citam ausência de permissão em política de identidade. Esses resultados não significam recursos ausentes ou configuração incorreta.

A referência CloudFormation da assinatura direta foi lida como `arn:aws:sns:us-east-2:620444453976:posta-ses-events:643da84d-05f0-49c2-9329-0f9a519b7468`, mas sua confirmação/envelope/redrive não pôde ser revalidada no SNS. `SignatureVersion` do tópico também continua desconhecida. Nenhuma compatibilidade de assinatura foi alterada.

As permissões de leitura necessárias para preencher as lacunas são exatamente as ações acima, nos recursos/escopos apropriados conforme IAM. Não foi criada, anexada ou alterada política, role ou credencial. Uma decisão administrativa de acesso é necessária; este relatório não pede permissões de mutação nem uso de root como contorno.

## Execução e limites

Executado o script fixo `node scripts/posta-aws-inventory.mjs --profile rhcursos-email-deployer`, com STS prévio, região explícita, endpoints configurados ignorados e timeouts. Terminou **exit1** porque o inventário é parcial e `production_ready:false`, não por falha de autenticação. Foram feitas somente consultas de metadados. Os JSON adjacentes preservam respostas saneadas, horários e recusas; o manifesto de hashes registra quatro artefatos e o código do inventário.

Não houve SSM SendCommand/StartSession, leitura de banco/segredo, recepção ou exclusão SQS, SNS Publish, SES send, deploy, alteração IAM ou habilitação de ACK. Não foi comprovado runtime instalado, backup/restauração, isolamento de credenciais, contenção, estado da seleção MAIN ou Cloudflare.

O [mapa de migração0018](../architecture/nota-migracao-main-v2-0018.md) permanece com duas rotas. Este inventário não determina se o host usa fonte V1 ou MAIN V2, pois metadados de stacks não revelam o head/schema/seleção e o acesso EC2/SSM foi recusado. Não há base para executar prepare/select ou instalar novo indexCatalogHash em geração ativa. Plano selado0013, sucessão versionada, prova de cold-load/recuperação, ingressos/barreira e AC9 continuam pendências próprias.
