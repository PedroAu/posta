# P1 MAIN — preflight AWS somente leitura

**Coleta:** 03/12/2026, concluída às 21:57:26 UTC. **Escopo:** conta `620444453976`, região `us-east-2`, perfil local `rhcursos-email-deployer`. Base local `acaa145` e [pacote de decisão](source-p1-approval-package-20261203.md). Nenhuma política/documento foi publicado; nenhum `SendCommand`, acesso ao host/SQLite, cleanup ou envio foi executado.

## Consultas e resultados

| Consulta CLI (perfil `rhcursos-email-deployer`) | Resultado observado |
| --- | --- |
| `aws sts get-caller-identity --profile rhcursos-email-deployer --output json` | Conta `620444453976`; ARN `arn:aws:sts::620444453976:assumed-role/rhcursos-email-deployer/botocore-session-1796334899`. |
| `aws iam list-role-policies --profile rhcursos-email-deployer --role-name rhcursos-email-deployer --output json` | Nove policies inline, mesmas nove do histórico P0; nomes `PostaSourceP1Publisher6b5e2e08` e `PostaSourceP1Runner6b5e2e08` ausentes. |
| `aws iam get-role-policy --profile rhcursos-email-deployer --role-name rhcursos-email-deployer --policy-name NOME --output json` para cada uma das nove | Documentos legíveis; soma JSON compacta sem whitespace: **8.583 caracteres**. Detalhamento abaixo. |
| `aws ssm describe-instance-information --profile rhcursos-email-deployer --region us-east-2 --filters Key=InstanceIds,Values=i-088289af2e249c75e --query 'InstanceInformationList[].{InstanceId:InstanceId,PingStatus:PingStatus,PlatformType:PlatformType,AgentVersion:AgentVersion}' --output json` | Alvo único `i-088289af2e249c75e`, `Online`, Linux, SSM Agent `3.3.5390.0`. |
| `aws ec2 describe-instances --profile rhcursos-email-deployer --region us-east-2 --instance-ids i-088289af2e249c75e --query 'Reservations[].Instances[].{InstanceId:InstanceId,State:State.Name,IamInstanceProfile:IamInstanceProfile.Arn}' --output json` | Instância `running`; instance profile `arn:aws:iam::620444453976:instance-profile/posta-host-InstanceProfile-igiSEwWjPKgM`. |
| `aws ssm describe-document --profile rhcursos-email-deployer --region us-east-2 --name PostaSourceP1Snapshot-9bec6eb8e2263ff7 --query 'Document.{Name:Name,Status:Status,Version:DocumentVersion,Owner:Owner}' --output json` | `AccessDeniedException`: role ainda sem `ssm:DescribeDocument` nesse ARN. |
| `aws ssm describe-document --profile rhcursos-email-deployer --region us-east-2 --name PostaSourceP1Reconcile-fee1e6b326c8c423 --query 'Document.{Name:Name,Status:Status,Version:DocumentVersion,Owner:Owner}' --output json` | `AccessDeniedException`: mesma ausência de permissão no segundo ARN. |
| `aws ssm list-documents --profile rhcursos-email-deployer --region us-east-2 --filters Key=Name,Values=PostaSourceP1Snapshot-9bec6eb8e2263ff7 Key=Owner,Values=Self --query 'DocumentIdentifiers[].{Name:Name,Owner:Owner,Version:DocumentVersion}' --output json` | `AccessDeniedException`: role sem `ssm:ListDocuments` em Ohio. |

Contagem das policies existentes: `PostaCutoverReadMetadata` 968; `PostaHostCompactPublisher97375e5e` 319; `PostaHostCompactRunner97375e5e` 774; `PostaHostMetadataPublisher716d356c` 312; `PostaHostMetadataRunner716d356c` 760; `PostaSourceP0Publisher44cacac7` 506; `PostaSourceP0Runner44cacac7` 772; `rhcursos-email-deploy` 2.570; `rhcursos-sales-reactivation-extension` 1.602. A soma é 8.583. A contagem foi feita com `len(json.dumps(PolicyDocument, ensure_ascii=False, separators=(',', ':')))` de cada `GetRolePolicy`, sem imprimir os documentos completos. As candidatas locais `publisher-policy.json` e `runner-policy.json` têm 379 e 584 caracteres; a projeção atual é **9.546/10.240**, folga **694**.

## Decisão de preflight e limites

Identidade, quota inline, ausência dos **nomes de policies** e alvo EC2/SSM foram observados. A presença/ausência dos **documentos SSM** não foi observada: `AccessDenied` não significa `InvalidDocument`. A policy Publisher candidata concede `ssm:DescribeDocument` somente para os dois ARNs P1. Em uma execução especificamente aprovada, publicar essa policy após nova checagem de IAM e, antes de `CreateDocument`, consultar ambos os nomes/readback. Qualquer documento preexistente, erro de permissão ou hash divergente interrompe o pacote; não deduzir ausência nem substituir bytes.

Estas leituras são um instante do plano de controle AWS. Não verificam runtime Python, livre, identidades DB/WAL/SHM, writer exclusion, staging, tamanho atual, documento publicado, fonte elegível, deploy nem prontidão de envio/agendamento. Refazer STS, quota, EC2/SSM e pins próximos da execução após autorização; não usar esta observação como autorização para P1.

Antes da role correta, houve consultas acidentais pelo perfil `default` (IAM user `rhcursos-deployer-login`), negadas por falta de permissões; duas tentativas simultâneas receberam 429 de `CreateOAuth2Token`. As consultas relevantes acima foram repetidas em série com STS da role confirmado. Nenhuma chamada de mutação ocorreu.
