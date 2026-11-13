# Conferência AWS / Amazon SES — 11/10/2026

> Registro histórico de 11–12/10/2026. A saída do sandbox, o HTTPS e a conexão SNS foram concluídos em 13/10; um teste restrito foi entregue depois. As cotas e pendências abaixo descrevem aquelas consultas. Consulte o [estado consolidado](estado-do-projeto.md); nenhuma nova consulta AWS foi feita nesta revisão de 19/10.

## Atualização operacional — 12/10/2026

Remetente confirmado pelo proprietário: **pedro@rhcursos.com.br**. Domínio **rhcursos.com.br** cadastrado na conta Rhcursos, região us-east-2. Os três CNAMEs Easy DKIM foram adicionados na Cloudflare, com proxy desabilitado, e conferidos no DNS público. O console SES confirmou **Identity status: Verified**, **DKIM configuration: Successful**, assinaturas habilitadas e **RSA_2048_BIT**. O [CSV dos registros](../infra/aws/ses-dns-rhcursos.csv) contém os valores retornados pela AWS. Os registros existentes de email foram preservados.

O transporte SES v2, diagnóstico de prontidão e processamento de eventos SNS assinados estão implementados e testados localmente. Nenhuma campanha ou email externo foi enviado. A política `PostaSESOhio` foi criada e anexada ao usuário `rhcursos-deployer-login` após autorização explícita do proprietário. O console confirmou a política na lista de permissões do usuário ([registro](evidence/iam-ses-applied.json), [captura](evidence/iam-ses-applied.jpg)). O perfil CLI `default` foi renovado e a identidade foi confirmada pelo STS como `arn:aws:iam::620444453976:user/rhcursos-deployer-login`. O script da Posta consultou `GetAccount` e `GetEmailIdentity` sem erro usando credenciais temporárias. O [diagnóstico real](evidence/ses-runtime-current.json) confirmou domínio verificado, DKIM SUCCESS, sandbox e cota disponível. A consulta aos recursos SNS/configuration set aguarda sua configuração; não houve chamada SendEmail. Produção, endpoint público HTTPS e assinatura de eventos continuam pendentes. A [implantação AWS preparada](aws-implantacao.md) detalha permissões, validação, hospedagem e próximos passos.

O painel da conta foi consultado novamente em 12/10: **Sandbox**, saúde **Healthy**, limite de **200 emails/24h**, taxa de **1 email/segundo**, **0 enviados e 200 restantes**. Registro: [painel de 12/10](evidence/ses-account-current.jpg).

Os itens abaixo preservam a fotografia original de 11/10/2026; a ausência de identidades foi resolvida nesta atualização.

Conferência ao vivo, somente de leitura, após autenticação do proprietário com MFA no navegador. Nenhum email foi enviado. Não foram criadas identidades, políticas, chaves ou solicitações de acesso de produção.

## Estado confirmado no console

| Item | Resultado |
| --- | --- |
| Conta | Rhcursos — 620444453976 |
| Região | us-east-2 — US East (Ohio) |
| Saúde da conta SES | Healthy |
| Ambiente SES | Sandbox |
| Limite diário exibido | 200 emails por período de 24 horas |
| Taxa máxima exibida | 1 email por segundo |
| Uso diário exibido | 0 envios; 200 restantes |
| Identidades cadastradas | 0: nenhum domínio ou email |

Fontes autenticadas: [Painel SES](https://us-east-2.console.aws.amazon.com/ses/home?region=us-east-2#/account) e [Identidades SES](https://us-east-2.console.aws.amazon.com/ses/home?region=us-east-2#/identities). Esses resultados descrevem somente esta região e podem mudar após configurações futuras.

## Acesso local da aplicação

O perfil CLI `default` foi reautenticado e corresponde a `arn:aws:iam::620444453976:user/rhcursos-deployer-login`, na mesma conta. As chamadas `ses:GetAccount`, `ses:ListEmailIdentities` e `ses:ListConfigurationSets` retornaram `AccessDeniedException`. A consulta no navegador com o perfil do proprietário permitiu confirmar os dados acima; isso não concede permissões ao perfil CLI.

A política [ses-readonly-us-east-2.json](../infra/iam/ses-readonly-us-east-2.json) está preparada apenas como arquivo local, para revisão. Não foi aplicada. Ela permite consultar estado e identidades do SES em us-east-2, sem enviar emails ou alterar recursos.

## Etapas previstas em 11/10 — histórico

1. Definir o domínio e o email remetente da Posta.
2. Cadastrar a identidade correspondente e concluir a verificação necessária; para domínio, configurar os registros DNS informados pelo SES.
3. Definir o acesso da aplicação com permissões próprias e limitadas, sem utilizar a sessão root do proprietário como credencial de runtime.
4. Preparar o transporte SES, o endpoint público HTTPS para cancelamento e o tratamento de eventos de entrega/bounce/complaint.
5. Validar um teste autorizado; solicitar acesso de produção para campanhas a destinatários não verificados.

No sandbox, o SES restringe os destinatários a identidades verificadas, com a exceção do simulador de mailbox. Veja a [documentação AWS sobre sandbox](https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html).

Estado original em 11/10: integração AWS ainda não conectada. A instalação dos pacotes AWS SDK não comprovava autenticação, permissão, identidade verificada ou envio. Consulte a atualização acima para as capacidades implementadas em 12/10.
