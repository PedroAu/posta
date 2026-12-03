# Acesso AWS e prontidão atual — consulta somente leitura, 03/12/2026

**Acesso expirado confirmado; serviços e prontidão operacional atuais não verificados.** A verificação ocorreu às 17:29:48–49 UTC (14:29:48–49 Brasília). AWS CLI `2.36.28` instalada, compatível com o requisito mínimo 2.32.0 da skill de sign-in.

`aws sts get-caller-identity` no perfil padrão e no perfil `rhcursos-email-deployer` retornou código 255 e a mesma mensagem:

> aws: [ERROR]: Your session has expired. Please reauthenticate using 'aws login'.

Essa é a falha observada no cliente ao resolver a sessão; não comprova que uma chamada autenticada tenha chegado ao STS. Não foi obtida identidade atual. A configuração local do perfil Posta aponta para a role `arn:aws:iam::620444453976:role/rhcursos-email-deployer`, região `us-east-2`, usando `source_profile=default`. Isso é configuração, não confirmação de conta/role efetiva ou de permissões. O default tem região `sa-east-1`, portanto a região do inventário Posta permanece explicitamente Ohio.

SES (conta, remetente, DKIM, quota e destinos), SNS (assinatura/tópico), SQS (atributos/retention/contagens) e SSM/EC2 (registro/ping/instância) ficam `null` com motivo `credentials_expired_before_identity_verification`. Nenhuma dessas consultas de serviço foi tentada após falhar a identidade. Estados descritos em `docs/implantacao-posta-producao.md` são somente históricos e não foram promovidos a observação atual.

## Pedido concreto de acesso

“Posso executar `aws login` para renovar a sessão padrão usada pelo perfil Posta? Depois verificarei a identidade da conta esperada e retomarei apenas consultas de metadados de SES, SNS, SQS e SSM/EC2.”

A [skill signing-in-to-aws](/Users/pedroaugusto/.agents/skills/signing-in-to-aws/SKILL.md) determina: “You MUST ask the user for confirmation before running `aws login`.” Por isso o comando não foi executado nem o navegador aberto. A confirmação deve ser obtida antes dessa ação; nenhuma autorização de implantação, mudança IAM, envio ou custo decorre do login.

Após o login: executar STS para o perfil nomeado, conferir conta/ARN e então o inventário fixo `node scripts/posta-aws-inventory.mjs --profile rhcursos-email-deployer`. O script foi inspecionado: consulta somente metadados e sempre mantém `production_ready:false`; não executa comando SSM, recebe/exclui mensagens, publica SNS, envia email ou lê segredos. `AccessDenied` futuro deve ser registrado como acesso insuficiente, sem concessão automática de permissões. Mesmo inventário completo não comprova estado interno dos serviços, gates, backup/restauração, contenção ou recuperação.

A evidência JSON adjacente registra timestamps, comandos, retornos, configuração não secreta e SHA do inventário. Nenhuma chave, token ou cache de credenciais foi lido/exportado. Nenhum login, SSM remoto, deploy, ACK, delete ou envio ocorreu. Não há teste de código novo: esta entrega é observação de acesso e documentação, não execução da suíte ou mudança de produção.

## Inventário preparado, ainda não executado

Todas as consultas abaixo usam `--profile rhcursos-email-deployer --region us-east-2 --output json --no-cli-pager --no-cli-auto-prompt`, após STS confirmar a conta `620444453976`. Os nomes são referências históricas fixadas no script; existência, identidade e estado serão revalidados. O script ignora endpoints configurados, limita tentativas e timeout e encerra antes dos serviços se a conta divergir.

| Área | Consulta exata / recurso | Prova limitada esperada |
|---|---|---|
| Identidade | `aws sts get-caller-identity` | Conta e ARN efetivos da sessão; não todas as permissões |
| SES | `aws sesv2 get-account` | Sandbox/produção, sending flag da conta e quota |
| Remetente | `aws sesv2 get-email-identity --email-identity rhcursos.com.br` | Verificação e DKIM do domínio |
| Eventos SES | `aws sesv2 get-configuration-set-event-destinations --configuration-set-name posta-marketing` | Destino SNS habilitado e tipos de evento |
| SNS HTTPS | `aws sns get-subscription-attributes --subscription-arn arn:aws:sns:us-east-2:620444453976:posta-ses-events:cc3abf70-d466-4d4f-8324-992678b91d8c` | Confirmação, endpoint/protocolo, raw delivery e filtro |
| Tópico SNS (consulta adicional fixa) | `aws sns get-topic-attributes --topic-arn arn:aws:sns:us-east-2:620444453976:posta-ses-events` | `SignatureVersion` atual, se permitido; omitir política bruta do relatório |
| SQS eventos | `aws sqs get-queue-attributes --queue-url https://sqs.us-east-2.amazonaws.com/620444453976/posta-event-direct-queue-EventQueue-OxHrc9DnY1M4 --attribute-names ApproximateNumberOfMessages ApproximateNumberOfMessagesNotVisible ApproximateNumberOfMessagesDelayed MessageRetentionPeriod VisibilityTimeout KmsMasterKeyId RedrivePolicy` | Contagens aproximadas e configuração; não leitura de mensagens |
| SQS falha da assinatura | Mesma consulta de atributos, URL `https://sqs.us-east-2.amazonaws.com/620444453976/posta-event-direct-queue-SubscriptionFailureQueue-GivjnUG815kO` | Acúmulo pontual e retenção, sem consumo/delete |
| SSM | `aws ssm describe-instance-information --filters Key=InstanceIds,Values=i-088289af2e249c75e` | Registro e ping, sem comando remoto |
| EC2 | `aws ec2 describe-instances --instance-ids i-088289af2e249c75e` | Identidade/estado da instância, sem inferir saúde interna |
| Stacks | `aws cloudformation describe-stacks --stack-name` para `posta-host`, `posta-events`, `posta-freshness-authority`, `posta-event-direct-queue`; `list-stack-resources` nas duas últimas | Vínculo dos identificadores antigos aos recursos atuais |
| Autoridade | `aws dynamodb describe-table --table-name posta-freshness-authority-AuthorityTable-8QA4U396H3FB` e `describe-continuous-backups` no mesmo nome | TableId esperado `a428dcf3-da71-4f5c-ae16-5be335a49c9a`, chaves, KMS/PITR e proteção; não continuidade lógica |
| Alarmes | `aws cloudwatch describe-alarms --alarm-names posta-event-direct-queue-EventAgeAlarm-5lmLChr8MPhT posta-event-direct-queue-SubscriptionFailureAlarm-PTYqutidAYgs` | Estado pontual e ações, sem inferir entrega do alerta |
| Mediador | `aws lambda list-functions` com paginação completa e filtro local prefixo `posta` | Funções visíveis; ausência não exclui recursos sem permissão ou outro nome |

A consulta adicional de tópico não integra o script atual e será separada, somente após identidade válida. Atributos sensíveis de políticas não serão copiados indiscriminadamente. Não haverá `ReceiveMessage`, `DeleteMessage`, `Publish`, `SendEmail`, `SendCommand`, `StartSession`, mutação IAM, `TransactWriteItems`, deploy ou login sem a confirmação pendente.

## Lacunas de implantação que esse inventário não fecha

O quadro local de 03/12 registra produção/envio fechados, ingressos duráveis/barreira e integração de autoridade ainda em execução. As provas de systemd, TLS, recuperação e Workerd são locais/sintéticas; é necessário conferir release/pins/units efetivos e contenção no host em uma etapa própria autorizada. O inventário de metadados não executará essa etapa. A medição HTTP 0018 ainda não aceita AC9. Cloudflare/Access e o registro independente de continuidade não foram consultados nem comprovados. Login válido permite retomar observações, mas não torna esses componentes implantados ou prontos.

Nenhum resultado histórico será convertido em verde: erros de permissão, recursos ausentes ou respostas incompletas terão motivo explícito e valor desconhecido. O próximo passo imediato continua aguardando a resposta ao pedido de login enviado pelo coordenador.
