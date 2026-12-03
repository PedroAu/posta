# Aplicação autorizada da política de leitura — 03/12/2026

**Instalação confirmada; as seis ações antes negadas responderam após a aplicação.** O usuário aprovou explicitamente a política candidata na role `rhcursos-email-deployer`. Não houve ampliação do documento aprovado nem outra mutação remota.

## Pré-condições e alteração

Às 18:02:28 UTC, STS confirmou `arn:aws:iam::620444453976:user/rhcursos-deployer-login` no perfil default e a sessão `arn:aws:sts::620444453976:assumed-role/rhcursos-email-deployer/botocore-session-1796319802` no perfil de trabalho. Conta `620444453976`; nenhum uso de root ou novo login.

O arquivo [aprovado](../../infra/aws/candidates/access/posta-cutover-readonly-metadata-policy.json) permaneceu com SHA-256 `4263aec758cddc12eded51f46256d89aa9af3d40a8ca41f35dfbe7df77839bfb`, idêntico ao [pedido revisável](aws-cutover-read-access-request-20261203.md). São seis ações de leitura em quatro statements, com condição regional Ohio; não é uma permission boundary nem uma auditoria integral das permissões da role.

GetRolePolicy retornou NoSuchEntity para `PostaCutoverReadMetadata`. ListRolePolicies encontrou somente `rhcursos-email-deploy` e `rhcursos-sales-reactivation-extension`; ListAttachedRolePolicies retornou lista vazia. As duas políticas inline foram lidas e preservadas. Uma segunda consulta confirmou a ausência do nome imediatamente antes da escrita; essa consulta não é CAS e não constitui prova contra um administrador concorrente.

Executado somente `iam:PutRolePolicy` na role `rhcursos-email-deployer`, nome `PostaCutoverReadMetadata`, com o arquivo aprovado. Retorno exit0 às **18:03:26 UTC (15:03:26 Brasília)**. GetRolePolicy posterior confirmou igualdade estrutural exata do documento instalado e das duas políticas anteriores com suas cópias prévias. O [registro JSON](aws-read-policy-application-20261203.json) contém identidade, comandos, horários, resultados e documentos de comparação. Não houve alteração de trust policy, perfil local, usuário, attachment ou política anterior.

## Inventário posterior

`node scripts/posta-aws-inventory.mjs --profile rhcursos-email-deployer` terminou exit1 às 18:03 UTC porque `production_ready:false` e permanece uma resposta SNS incompleta para o coletor. **Não houve AccessDenied nesse inventário.** O [JSON posterior](aws-read-policy-application-20261203-inventory.json) preserva as observações; as [consultas SNS complementares](aws-read-policy-application-20261203-sns.json) terminaram exit0.

| Área | Observação posterior | Limite |
|---|---|---|
| EC2 | Instância prevista `running`, t4g.small, arm64 | Não comprova serviço/aplicação ou banco |
| SSM | Instância registrada, PingStatus `Online` | Não executado SendCommand ou StartSession |
| SES identidade | `rhcursos.com.br` verified_for_sending=true, DKIM SUCCESS | Não libera gates ou envio Posta |
| SES destinos | SNS esperado habilitado para BOUNCE, COMPLAINT e DELIVERY | Não prova entrega fim a fim |
| SNS tópico | Duas assinaturas confirmadas, zero pendentes | `SignatureVersion` não consta dos atributos retornados; continua desconhecida neste registro |
| SNS HTTPS | Endpoint Posta esperado, PendingConfirmation=false, RawMessageDelivery=false, redrive para DLQ `posta-event-dlq-EventDlq-srifnVGvZBoG` | `FilterPolicy` não retornado; coletor mantém incomplete_response. Não inferir filtragem nem mudar política |
| SNS SQS | Endpoint da fila direta esperado, PendingConfirmation=false, RawMessageDelivery=false, redrive para SubscriptionFailureQueue esperada | Não houve ReceiveMessage/DeleteMessage nem prova de consumo |
| Alarmes | EventAge e SubscriptionFailure agora `OK`, ações e destinos esperados | Mudança observada em relação às 17:44 UTC; não causada por alteração desta tarefa nem prova de entrega dos alertas |
| Dynamo/SQS/stacks | Metadados continuam correspondentes; filas com contagens aproximadas zero, tabela ACTIVE/PITR habilitado | Não prova continuidade lógica, processamento ou composição operacional |
| Lambda/runtime | Zero funções visíveis com prefixo `posta`; runtime não inspecionado | Inventário mantém autoridade `storage_observed_mediator_absent` e produção não pronta |

O inventário anterior com recusas e alarmes INSUFFICIENT_DATA permanece [preservado](aws-inventory-current-20261203.md), com seu horário próprio. Não foi reescrito como se tivesse obtido os resultados posteriores.

## Validação e continuidade

Validações: hash do candidato aprovado, identidades STS, ausência prévia do nome, comparação de documentos IAM após instalação, consultas de leitura efetivas, JSON local e diff-check. Não foram executados novamente gates npm neste recorte exclusivamente administrativo/documental; nenhum código de aplicação foi modificado.

As leituras não comprovam backup/restauração, schema/head/seleção MAIN, relógio, contenção, Cloudflare, barreira ou AC9. A [decisão de migração 0018](../architecture/nota-migracao-main-v2-0018.md) continua sem escolha de rota por falta de inspeção interna do host. A única escrita remota foi a política aprovada; não houve deploy, operação no banco/autoridade, SendCommand, Receive/Delete, ACK ou envio.

Se posteriormente for decidido retirar esta concessão, o objeto adicionado tem nome próprio e os documentos anteriores estão preservados. Nenhuma remoção foi autorizada ou executada aqui; não restaurar políticas anteriores por sobrescrita indiscriminada.
