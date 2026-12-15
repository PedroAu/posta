# Posta — preflight AWS pós-P1 concluído em 14/12/2026

## Resultado final das 18h56, horário de Brasília

**Consulta concluída.** A [saída sanitizada](post-p1-readonly-preflight-20261214-1855.json) confirma a conta e a role esperadas, EC2 em execução, agente SSM online, cotas IAM e versionamento do S3 ativo. O processo terminou com código 0 e `complete:true`. Não há autorização técnica de execução no host, migração ou envio.

1. Após aprovação específica de Pedro, foram reconferidos identidade, hashes, quota de 10.240, lista estável de 12 políticas, total estimado de 9.723 caracteres, prazo e ausência de `PostaBackupList20261214`. Um único PutRolePolicy retornou sucesso às 18h55min42s. A leitura de volta coincidiu com o documento aprovado. Durante a consulta, eram 13 políticas e 10.224 caracteres estimados.
2. O runner fixado foi executado uma vez às 18h55min48s. Uma única página completa trouxe 33 versões e cinco marcadores de exclusão em 36 chaves, sem identificador de versão nulo. Conferência do registro privado em modo 0600 encontrou 31 arquivos atuais não vazios com extensão SQLite, cinco chaves com marcador de exclusão atual e duas versões históricas. O registro privado ficou fora do repositório.
3. Após nova conferência da role, nome e conteúdo, um único DeleteRolePolicy da concessão de listagem retornou sucesso às 18h56min11s. Às 18h56min15s, NoSuchEntity e a comparação da lista original confirmaram a remoção. A permissão de resumo do IAM continuou instalada com prazo até a meia-noite de Brasília.
4. O [candidato de 14/12 às 03h04](post-p1-backup-head-20261214.md) foi identificado pelos metadados e teve os cabeçalhos confirmados às 18h59 em autorização separada. Não houve leitura do conteúdo, comando no host, restauração, migração, implantação ou envio. A inspeção do host e a recuperação de uma cópia isolada continuam pendentes, assim como a integração da rota de teste.

## Resultado das 18h49 de 14/12, horário de Brasília

Pedro autorizou a concessão temporária `iam:GetAccountSummary`, indicou um destinatário interno e aprovou a implantação e um primeiro teste quando as verificações técnicas passarem. A aprovação não inclui campanha para a base. O rascunho local é privado e não está agendado.

1. STS e IAM confirmaram a conta e a role esperadas. Duas listagens completas coincidiram. As 11 políticas inline somavam 9.546 caracteres compactos. A leitura pelo novo nome devolveu `NoSuchEntity`.
2. Às 18h49min04s foi iniciado um único `PutRolePolicy` de `PostaSummaryRead20261214`. O retorno foi 0. Às 18h49min09s, a leitura confirmou nome, role e documento iguais à [proposta aprovada](../../infra/aws/candidates/access/posta-summary-read-20261214.json). A concessão termina às 00h de 15/12 em Brasília. O documento permanece na role após esse horário.
3. O [runner aprovado](post-p1-aws-readonly-preflight-package-20261204.md) manteve os hashes do pacote. A [nova execução](post-p1-readonly-preflight-20261214-1849.json) confirmou EC2 ligada, SSM online, as duas policies de P1 presentes, 12 políticas inline, 9.723/10.240 caracteres estimados e zero políticas gerenciadas anexadas de 20 possíveis. A consulta do resumo do IAM passou.
4. O S3 recusou `GetBucketVersioning`. O processo terminou com código 1 antes de listar versões. Não houve download, journal de versões, SSM SendCommand, migração, deploy ou envio. A permissão de listagem ainda não foi testada. Esta recusa não informa se existem backups.

### Escopo de acesso ao S3 aprovado e executado

A [proposta temporária](../../infra/aws/candidates/access/posta-backup-list-20261214.json) foi autorizada separadamente. SHA-256 `f0142bf7d32db216350c2a8b0af1a97c97f1584e5cae3c0ac3b6f253582b20fe`. A [referência do S3](https://docs.aws.amazon.com/service-authorization/latest/reference/list_s3.html) identifica as ações e condições. A concessão restringe as duas ações ao bucket do Posta até 00h de 15/12 em Brasília. A listagem exige prefixo exato `backups/` e no máximo 100 itens por chamada. O limite de uma página é do runner. A política não permite abrir ou modificar arquivos.

O procedimento aprovado previa usar apenas o nome novo `PostaBackupList20261214` na mesma role. Revalidar identidade, hash, prazo, cotas, soma, ausência e estabilidade dos nomes antes de gravar. Os 501 caracteres compactos deixariam 16 de folga na medição das 18h49. Conferir a leitura, executar uma vez o mesmo runner e remover somente a nova política S3 após conferir nome, role e conteúdo. Confirmar a remoção. Parar diante de conflito, prazo vencido para inclusão ou resultado incerto. Não alterar as demais políticas. Mesmo uma listagem completa não demonstra restauração.

### Primeiro teste interno

Os três ensaios dirigidos passaram no Linux com Node 26.14.0 sem rede externa. O [núcleo com AWS simulada](../../tests/platform.test.mjs) aceitou uma única solicitação entre duas concorrentes, recusou outro destinatário e manteve campanhas desativadas. A [aplicação operacional](../../server/operational-application.mjs) ainda responde 503 ao POST de teste antes de chegar ao coordenador, inclusive com [consulta de revisão autenticada](../../tests/operational-campaign-revision-inspect.test.mjs). A [regressão de rotas](../../tests/operational-queue-api.test.mjs) também passou. Isso descreve o código local, sem testar o host remoto.

Antes de transmitir, integrar e validar o teste único no serviço operacional, conferir o proprietário configurado, inscrição, consentimento e supressões, remetente e SES reais. Concluir o [roteiro operacional](posta-post-p1-operational-gates-20261204.md), incluindo restauração e recuperação. Em caso de resultado incerto, reconciliar antes de qualquer nova tentativa.

## Escopo inicial

O proprietário autorizou inicialmente apenas o [runner de leitura pós-P1](post-p1-aws-readonly-preflight-package-20261204.md) na conta `620444453976`. A ampliação posterior para o ajuste no IAM está registrada acima.

## Resultado das 18h21 de 14/12, horário de Brasília

O novo login da origem `default` concluiu pelo navegador e renovou a sessão local. A [saída sanitizada](post-p1-readonly-preflight-20261214.json) da repetição do runner aprovado confirma a conta `620444453976`, role `rhcursos-email-deployer`, instância esperada em `us-east-2` ligada e agente SSM online. A leitura de identidade da role passou. A quinta operação, `iam:GetAccountSummary`, recebeu `access_denied` e o processo terminou com código 1. O motivo específico da recusa não foi identificado. Não houve consulta avulsa nesta repetição.

Ficaram sem verificação as cotas, a lista de políticas e o versionamento e as versões no S3. O runner não chegou ao S3 e não gravou um journal de versões. Nenhum comando no host, implantação, mudança de permissão ou envio nesta execução. O [roteiro de produção](posta-post-p1-operational-gates-20261204.md) continua no passo 1.

### Proposta para decisão do proprietário

Uma nova política inline `PostaSummaryRead20261214` somente na role acima, com [estes bytes](../../infra/aws/candidates/access/posta-summary-read-20261214.json) e SHA-256 `7b1f21d934bca854fa37c869c64b792a6da89fa19cc2251a7d5425cb7985930d`. A ação [GetAccountSummary](https://docs.aws.amazon.com/IAM/latest/APIReference/API_GetAccountSummary.html) expõe o resumo de uso e cotas do IAM da conta a quem assumir a role. O runner usa duas cotas. A [ação não aceita ARN de recurso](https://docs.aws.amazon.com/service-authorization/latest/reference/list_iam.html#iam-GetAccountSummary). A [condição temporal](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_elements_condition_operators.html#Conditions_Date) desativa esta concessão na virada de 14 para 15/12 em Brasília. O documento continua ocupando 177 caracteres compactos até remoção separada.

Somente com autorização explícita, confirmar por STS e IAM a identidade, a lista completa de políticas inline, seus tamanhos e a ausência do nome. Respeitar o [limite agregado de 10.240 caracteres](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_iam-quotas.html), sem presumir a folga histórica. Conferir o nome imediatamente antes de um único `PutRolePolicy` e verificar a leitura de volta. A AWS não oferece criação condicional nesta operação. Parar se houver colisão, divergência, prazo vencido, quota insuficiente ou resultado incerto. Não substituir ou remover políticas. Depois da conferência repetir somente o runner fixado, com uma página S3 de até 100 resultados e possíveis custos da consulta. Não ampliar permissões em caso de nova recusa.

## Histórico anterior à renovação

**Complemento da execução.** Após a falha do runner, houve duas tentativas diagnósticas avulsas de `sts get-caller-identity`, fora do runner autorizado. Não confirmaram a identidade. A tentativa de autenticação remota do perfil de origem, coberta pela autorização prévia de login, ainda não comprovou renovação da sessão. Restringir a revalidação ao próprio runner após o login.

- `python3 scripts/post_p1_readonly_preflight.py --execute` terminou com código 1 e relatório sanitizado `complete:false`, `blockedAt:"sts.get-caller-identity"`, `reason:"query_failed"`, `steps:{}`, `executionReady:false`, `migrationSourceEligible:false` e `sendPermitted:false`. Nenhuma identidade STS foi confirmada; o runner não avançou para EC2, SSM, IAM ou S3.
- Uma repetição diagnóstica da mesma chamada STS, sem publicar stdout ou credenciais, retornou código 255 e a mensagem do AWS CLI: `Your session has expired. Please reauthenticate using 'aws login'.` O perfil `rhcursos-email-deployer` está configurado para assumir uma role a partir do perfil `default`; a sessão do navegador, sozinha, não renovou a origem da CLI.
- `aws login --profile rhcursos-email-deployer` foi recusado localmente porque o perfil contém configuração de Assume Role. `aws login --profile default` abriu o fluxo oficial no Chrome, mas a página AWS Sign-In apresentou HTTP 400 `Bad Request` antes do callback local; a execução foi interrompida. Não alteramos manualmente perfil, cookies, IAM, policy, serviço ou recurso AWS nesta tentativa. Nenhuma URL OAuth, código, token ou ARN de sessão foi preservado neste registro.

O HTTP 400 não identifica, por si, se a causa é sessão/cookie do navegador, política de login, região ou falha do serviço. Não limpar cookies nem mudar permissões como correção presumida. A próxima tentativa requer resolver o fluxo de autenticação da origem `default` e então repetir o **mesmo** runner; a primeira etapa deve confirmar conta e role antes das demais leituras. O preflight continua **incompleto**, e nenhuma versão de backup, quota atual, estado do host, fonte migrável ou prontidão de envio foi comprovada.
