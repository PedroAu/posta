# Posta — inventário AWS somente de leitura, 09/11/2026

Entre 23:11 e 23:13 UTC, as consultas foram feitas em `us-east-2` após verificar a conta `620444453976`. O perfil `rhcursos-email-deployer` confirmou a conta, mas não tinha acesso a EC2, SSM, identidade SES, destino SES ou assinatura SNS; as consultas adicionais foram feitas no CloudShell autenticado como root. Não houve comando SSM na instância, alteração de recursos ou envio.

- As stacks `posta-host` e `posta-events` retornaram, respectivamente, `UPDATE_COMPLETE` e `CREATE_COMPLETE`; suas saídas coincidem com a instância e o tópico históricos.
- A instância `i-088289af2e249c75e` foi reportada como `running`, `t4g.small`, `arm64`; IMDS exige token e usa hop limit 2. O agente SSM foi reportado `Online`. Esses metadados não verificam processos, flags ou acesso efetivo dentro do host.
- A conta SES foi reportada com acesso de produção e envio habilitados, quota de 50.000 por 24 horas e taxa máxima de 14 por segundo. O domínio `rhcursos.com.br` foi reportado verificado para envio com DKIM `SUCCESS`. Esses estados não autorizam campanhas nem comprovam entrega.
- O destino habilitado do conjunto `posta-marketing` inclui `BOUNCE`, `COMPLAINT` e `DELIVERY` para `posta-ses-events`. A assinatura HTTPS histórica está confirmada, aponta ao webhook Posta, tem raw delivery desligado e retornou `RedrivePolicy: null`. Isto não comprova retenção durável de falhas ou recebimento e processamento pelo aplicativo.
- `ListTables` não retornou tabelas com prefixo literal `posta` e `ListQueues` não retornou filas com prefixo `posta`, nessa conta e região. Essa busca por nome não exclui recursos nomeados de outra forma, em outras regiões ou contas, nem estabelece a inexistência de qualquer mecanismo alternativo.

A autoridade independente, contenção do processo antigo, entrada durável de descadastro/eventos e recuperação seguem não verificadas. Este inventário não demonstra prontidão de produção, versão implantada, integridade do banco ou situação dos gates no processo ativo. Não foi promovida alteração de infraestrutura.
