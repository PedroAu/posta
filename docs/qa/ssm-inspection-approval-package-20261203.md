# Pedido único de autorização — inspeção interna Posta

**Preparado, aguardando autorização específica. Nenhuma chamada AWS nesta consolidação.**

Proposta de aprovação: **autorizar, pela role `rhcursos-email-deployer`, a adição das duas políticas inline exatas abaixo, a criação de um único documento SSM fixo e uma execução desse documento na instância `i-088289af2e249c75e`, em Ohio, seguida somente da leitura de seu resultado.** O roteiro consulta metadados e não abre SQLite, lê credenciais/PII, altera serviços, faz deploy, recebe/exclui mensagens, habilita ACK ou envia email. A execução cria processos e registros/arquivos operacionais do agente SSM. Publicação e execução estão abrangidas por este pedido; remoção posterior está separada e não está autorizada por ele.

## Identidade escolhida e capacidade observada

**Publisher e runner: o mesmo perfil `rhcursos-email-deployer`, role `arn:aws:iam::620444453976:role/rhcursos-email-deployer`, conta `620444453976`, região `us-east-2`.** Não há escolha de perfil a preencher depois nem fallback para root/default.

A [evidência IAM e de aplicação anterior](aws-read-policy-application-20261203.json) mostrou `CollectorExecutionRoles` permitindo `iam:PutRolePolicy`, GetRolePolicy e listagens em `arn:aws:iam::620444453976:role/rhcursos-email-*`, que abrange a própria role. PutRolePolicy nessa role foi efetivamente bem-sucedido às **18:03:26 UTC de 03/12/2026** para a política de metadados anteriormente aprovada. A [releitura IAM posterior](ssm-host-inspection-plan-20261203-iam.json) preserva as políticas visíveis. Portanto há evidência concreta para escolher essa role e conceder apenas os dois documentos candidatos, sem obter nova identidade. Não se afirma que essa permissão só possa conceder estes documentos: a limitação adicional é a aprovação exata e o procedimento.

Antes de executar, revalidar STS e as políticas. Se IAM/SCP/boundary/sessão recusarem a concessão ou publicação, parar e registrar. Nesse caso um administrador autorizado da conta precisa aplicar as duas políticas/publicar o documento exatos; não ampliar a role, assumir outra identidade ou usar root automaticamente. A ausência atual de SendCommand/CreateDocument é justamente resolvida somente pelas duas concessões propostas, caso aprovadas.

## Bytes aprováveis

O [manifesto completo](ssm-inspection-approval-package-20261203.json) prende nomes, alvo, versão, arquivos e a única substituição futura permitida. Todos os SHA-256 abaixo são dos arquivos locais, não de um recurso AWS ainda inexistente/não observado.

| Artefato | Nome/uso | SHA-256 |
|---|---|---|
| [Policy publisher](../../infra/aws/candidates/access/posta-host-inspection-document-publisher-policy.json) | inline `PostaHostMetadataPublisher716d356c` | `a54c561ffada5ff038bf833e1d5c9a78b57f9ae2c3c9600e7beb6f6873789457` |
| [Policy runner](../../infra/aws/candidates/access/posta-host-inspection-custom-ssm-policy.json) | inline `PostaHostMetadataRunner716d356c` | `46b2f236f31a2df5947ce39d74efa1bbdabdc4b949fc8d2c98fbbfa85e0f7a31` |
| [Put publisher](../../infra/aws/candidates/inspection/ssm-host-metadata-put-publisher.json) | RoleName e PolicyName fixos | `53f763a3c359da34051f04faa964e40a71b144f9b0c8c0fe95e9273c46d40e20` |
| [Put runner](../../infra/aws/candidates/inspection/ssm-host-metadata-put-runner.json) | RoleName e PolicyName fixos | `0e2babb08ff7d7be1d2a1c7e958d9d1d194b96849cc8cdddac3953087db8891b` |
| [Documento](../../infra/aws/candidates/inspection/ssm-host-metadata-document.json) | Conteúdo fixo, sem parâmetros | `716d356c108bab78f2fe582473849da59d9f02b7eb22a79be6c58ddf74452b34` |
| [CreateDocument](../../infra/aws/candidates/inspection/ssm-host-metadata-create.json) | Documento/tipo/target/versionName exatos | `444d00b2fd02629a824220d193043f83bb01fdba647f0f03732e1176a138e073` |
| [Template SendCommand](../../infra/aws/candidates/inspection/ssm-host-metadata-custom-request.template.json) | Versão 1, instância única; hash AWS ainda não resolvido | `a7612530f5fb916898a27ca76cca64918fa36bdeb8839ecd80c8b3b5f471380e` |

Nome fixo do documento: `PostaHostMetadata-716d356c108bab78f2fe582473849da59d9f02b7eb22a79be6c58ddf74452b34`. Seu ARN pertence à conta/região acima. Os ARNs exatos estão nas políticas, sem wildcard de documentos ou instâncias. A política publisher permite somente CreateDocument/GetDocument/DescribeDocument nesse documento; a runner permite SendCommand nesse documento+instância, GetDocument/DescribeDocument no documento e GetCommandInvocation regional. Não conceder a candidata antiga AWS-RunShellScript nem a política de cleanup neste fluxo.

## Sequência autorizável, com paradas obrigatórias

Todos os comandos usam `--profile rhcursos-email-deployer --region us-east-2 --output json --no-cli-pager --no-cli-auto-prompt --cli-connect-timeout 5 --cli-read-timeout 10`, com `AWS_IGNORE_CONFIGURED_ENDPOINT_URLS=true`, `AWS_MAX_ATTEMPTS=1` e `AWS_PAGER=''`. Nenhum comando abaixo foi executado nesta preparação.

1. **Pré-condições:** STS deve confirmar a role/conta; EC2/SSM devem confirmar o alvo. Recalcular todos os hashes. Ler e preservar as políticas existentes; GetRolePolicy dos dois novos nomes deve indicar ausência ou igualdade exata em uma reconciliação documentada. Se houver conteúdo diferente, parar sem sobrescrever. Não instalar banco, recurso de rede ou dependência.
2. **PutRolePolicy publisher → conferência:** `aws iam put-role-policy --cli-input-json file://infra/aws/candidates/inspection/ssm-host-metadata-put-publisher.json` com as opções comuns. Reobservar pelo GetRolePolicy até documento exato; registrar resposta. Não seguir só por exit0.
3. **PutRolePolicy runner → conferência:** mesmo fluxo usando `infra/aws/candidates/inspection/ssm-host-metadata-put-runner.json`. Conferir novamente que políticas prévias permaneceram inalteradas. As duas políticas novas não incluem UpdateDocument/DeleteDocument, concessão de shell genérico ou alteração IAM.
4. **Pré-existência do documento → CreateDocument:** consultar GetDocument/DescribeDocument pelo nome fixo. Ausência válida permite `aws ssm create-document --cli-input-json file://infra/aws/candidates/inspection/ssm-host-metadata-create.json` com as opções comuns. Documento preexistente divergente ou cuja procedência não seja a tentativa registrada bloqueia; não atualizar/apagar para reutilizar o nome.
5. **GetDocument → DescribeDocument:** consultar nome fixo, `--document-version 1`; GetDocument também usa `--document-format JSON`. Exigir Owner `620444453976`, Active, Command/JSON, versão atual/latest/default 1, VersionName `v1-716d356c108bab78f2fe582473849da59d9f02b7eb22a79be6c58ddf74452b34`, TargetType `/AWS::EC2::Instance`, nenhum parâmetro/anexo/dependência. Comparar o JSON de Content inteiro com o arquivo revisado, inclusive o comando integral, e verificar HashType Sha256/Hash/CreatedDate antes e depois. A evidência fica ligada à mesma criação.
6. **Resolver somente DocumentHash:** a aprovação inclui substituir exclusivamente o placeholder do template pelo hash SHA-256 retornado pelo SSM e verificado na etapa anterior. Nenhum outro campo pode mudar. Gravar localmente `ssm-host-metadata-custom-request.verified.json`, recalcular seu SHA e registrar antes do envio. Isso evita fingir conhecer antecipadamente o hash AWS; não exige escolher parâmetros posteriormente. Divergência exige nova revisão, não preenchimento manual arbitrário.
7. **SendCommand, uma vez:** `aws ssm send-command --cli-input-json file://ssm-host-metadata-custom-request.verified.json` com as opções comuns, após repin dos arquivos/identidade/documento. Usar versão `1` e DocumentHashType Sha256 explícitos, Parameters vazio. Registrar CommandId.
8. **GetCommandInvocation do mesmo ID:** `aws ssm get-command-invocation --command-id <CommandId retornado> --instance-id i-088289af2e249c75e --plugin-name inspectMetadata` com as opções comuns. Acompanhar até terminal com espera limitada, sem reenviar. Guardar status/exit/saída JSON saneada, tempos e hashes. Truncamento, erro ou campos desconhecidos não viram evidência de sucesso.

## Resposta perdida, falha e concorrência

| Ponto incerto | Procedimento permitido pelo pedido |
|---|---|
| PutRolePolicy | Reobservar o mesmo nome/documento. Não assumir que timeout significa ausência; não fazer rollback automático, não ampliar políticas e não trocar nome. Só avançar após confirmação exata |
| CreateDocument | Reobservar o mesmo nome e confrontar conteúdo/identidade/versionName/CreatedDate com a intenção. DocumentAlreadyExists não é autorização de UpdateDocument/DeleteDocument. Incerteza de procedência bloqueia |
| Get/Describe | Repetir leitura limitada; qualquer troca/versão/hash/proprietário divergente bloqueia |
| SendCommand sem CommandId | **Não repetir SendCommand:** ele não oferece token de idempotência neste request. A tentativa pode já estar rodando. Parar para reconciliação administrativa; este pedido não adiciona ListCommands, CancelCommand ou execução alternativa |
| GetInvocation sem resultado | Continuar consultas do mesmo ID; InvocationDoesNotExist inicial pode ser propagação. Após limite operacional, registrar desconhecido e parar sem inferir término |

As verificações de ausência/igualdade IAM não são CAS contra outro administrador. Se houver mudança concorrente, parar; nenhuma substituição de política diferente foi aprovada. Os timeouts do agente/script limitam a execução pretendida, mas não tornam uma falha de comunicação prova de que o processo terminou.

## Riscos e exclusões que fazem parte da decisão

GetCommandInvocation exige recurso `*` e permite metadados/resultados de outras invocações regionais com ID conhecido; o procedimento restringe-se ao CommandId desta inspeção. A mesma role tem permissões IAM mais amplas pré-existentes, logo não há isolamento contra um titular que amplie deliberadamente seus próprios privilégios. O documento fixo limita o fluxo aprovado, não é WORM contra administradores. A execução não será usada como teste de envio ou alteração de flags.

O [contrato técnico](ssm-custom-document-plan-20261203.md) registra a confirmação em documentação oficial de ARN customizado+instância, versão/hash, riscos residuais e tamanho do documento. Não houve simulação IAM ou teste remoto desse novo documento. O [roteiro original](ssm-host-inspection-plan-20261203.md) lista exatamente leituras e limites: seleção/gênese e catálogo declarados não equivalem ao head/schema atual autenticado; backup/relógio são observações, sem prova de restauração ou continuidade.

## Remoção posterior — fora desta autorização

Após resultado terminal e evidência preservada, apresentar pedido separado para remover **somente** as inline policies `PostaHostMetadataPublisher716d356c` e `PostaHostMetadataRunner716d356c`, se ainda coincidirem com os hashes aprovados. Preservar `PostaCutoverReadMetadata` e as políticas preexistentes. A role já mostrou permissão IAM de DeleteRolePolicy, mas isso não constitui autorização de uso aqui.

Depois, um administrador com DeleteDocument no ARN exato poderá remover o documento, com aprovação específica, após conferir que continua havendo somente a versão 1 e que não há execução deste fluxo em andamento. Não há permissão DeleteDocument nas duas concessões deste pedido; a candidata de cleanup continua separada/não aplicada. Para remover o documento inteiro, a futura chamada usa `delete-document --name <nome-exato>` **sem `--force`**, depois das conferências; não apagar histórico SSM/CloudTrail nem outras versões inesperadas. Esta precisão substitui a sugestão anterior de informar versão 1 na remoção do documento inteiro. Exclusão/recriação jamais será usada para contornar conteúdo divergente.

O recurso e as concessões persistem até essa decisão posterior; não prometer expiração automática. Nenhum serviço novo de execução contínua, associação, envio, custo de hospedagem ou recurso de campanha é criado por este pacote. A execução SSM e seus registros operacionais seguem os termos/limites da conta, sem promessa de custo zero.
