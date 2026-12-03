# Inspeção SSM com documento fixo — alternativa para revisão

**Preparado, não publicado, não executado.** Substitui a proposta de conceder AWS-RunShellScript ao executor. A política ampla anterior não foi aplicada e não deve ser aplicada. O roteiro de metadados, limites e lacunas permanecem os do [plano de inspeção](ssm-host-inspection-plan-20261203.md); muda a fronteira de execução.

## Artefatos e identidade

- [Documento Command sem parâmetros](../../infra/aws/candidates/inspection/ssm-host-metadata-document.json): schema 2.2, um único passo `aws:runShellScript`, precondição Linux, timeout literal de 240s e comando fixo. Não aceita `commands`, paths, flags, payloads ou código do chamador.
- [Request CreateDocument](../../infra/aws/candidates/inspection/ssm-host-metadata-create.json): conteúdo exato, sem anexos, dependências, tags ou associações.
- [Template de execução](../../infra/aws/candidates/inspection/ssm-host-metadata-custom-request.template.json): instância fixa, versão numérica `1`, Parameters vazio e placeholder deliberadamente não resolvido para o hash AWS. Não é um request liberado para envio.
- [Política do executor](../../infra/aws/candidates/access/posta-host-inspection-custom-ssm-policy.json), [política de publicação](../../infra/aws/candidates/access/posta-host-inspection-document-publisher-policy.json) e [política de remoção](../../infra/aws/candidates/access/posta-host-inspection-document-cleanup-policy.json): propostas distintas, nenhuma aplicada.
- [Manifesto](ssm-custom-document-plan-20261203-hashes.json): hashes locais e vínculo ao pacote original.

Nome fixo: `PostaHostMetadata-716d356c108bab78f2fe582473849da59d9f02b7eb22a79be6c58ddf74452b34`.

ARN: `arn:aws:ssm:us-east-2:620444453976:document/PostaHostMetadata-716d356c108bab78f2fe582473849da59d9f02b7eb22a79be6c58ddf74452b34`.

O sufixo é SHA-256 do arquivo local completo: `716d356c108bab78f2fe582473849da59d9f02b7eb22a79be6c58ddf74452b34`. O documento tem 14.407 bytes, abaixo do limite de 64KB de conteúdo/parâmetros da API. Esse hash local **não será presumido igual ao hash calculado pelo SSM**: o hash AWS será obtido de CreateDocument/DescribeDocument e aceito somente após comparação do conteúdo retornado com o documento revisado. [CreateDocument](https://docs.aws.amazon.com/systems-manager/latest/APIReference/API_CreateDocument.html), [DescribeDocument](https://docs.aws.amazon.com/systems-manager/latest/APIReference/API_DescribeDocument.html).

## Aplicabilidade IAM confirmada na documentação

A tabela de autorização de SSM admite recursos `document` e `instance` para SendCommand; o guia oficial apresenta ARN de documento customizado. Assim, a política do executor usa somente o ARN acima e `arn:aws:ec2:us-east-2:620444453976:instance/i-088289af2e249c75e`, sem AWS-RunShellScript, wildcard de documentos ou targets por tags. Isso é suporte documentado do mecanismo, **não um teste IAM efetivo na conta**. [Autorização SSM](https://docs.aws.amazon.com/service-authorization/latest/reference/list_ssm.html), [configuração de Run Command](https://docs.aws.amazon.com/systems-manager/latest/userguide/run-command-setting-up.html).

Para SendCommand, os próprios ARNs fixam região e conta; não se acrescentam condições globais ao statement. O guia Run Command exige tratamento de `aws:ViaAWSService` quando são utilizadas condições globais nessa ação. Evita-se inventar uma condição que possa quebrar o fluxo ou ampliá-lo. GetCommandInvocation permanece `Resource:*` com RequestedRegion Ohio, porque não possui restrição por recurso; essa leitura pode alcançar outras invocações regionais com ID conhecido. GetDocument e DescribeDocument ficam restritos ao documento exato.

O executor recebe quatro ações: SendCommand, GetCommandInvocation, GetDocument e DescribeDocument. **Não** recebe CreateDocument, UpdateDocument, UpdateDocumentDefaultVersion, DeleteDocument, ModifyDocumentPermission, CreateAssociation, StartSession ou PassRole neste pacote. Publicação requer CreateDocument/GetDocument/DescribeDocument apenas no ARN exato; remoção posterior requer DeleteDocument/GetDocument/DescribeDocument apenas no mesmo ARN, em autorização separada. As propostas não atribuem uma nova identidade automaticamente.

## Imutabilidade prática e risco residual

O conteúdo é fixo para o executor restrito, sem parâmetros e sem poder de editar o documento. Não existe aqui promessa de WORM do recurso contra administradores da conta. UpdateDocument trabalha com nova versão; mudanças no pacote exigirão **novo nome derivado de novo hash**, nova revisão e nova política, nunca atualização do documento existente. Nunca usar `$LATEST`/`$DEFAULT`. A API de execução aceita versão explícita e hash SHA-256 criado pelo serviço. [UpdateDocument](https://docs.aws.amazon.com/systems-manager/latest/APIReference/API_UpdateDocument.html), [SendCommand](https://docs.aws.amazon.com/systems-manager/latest/APIReference/API_SendCommand.html).

O IAM não foi demonstrado capaz de impor o campo DocumentHash ou a versão numérica na requisição; essa obrigação pertence ao procedimento e ao request revisado. Administradores com permissões de atualização/exclusão podem criar outra versão ou recriar o mesmo nome. O executor deve verificar conteúdo, proprietário, versão, CreatedDate e hash novamente antes do envio, usar hash explícito na chamada e não reutilizar evidência de recurso anterior. O hash evita executar conteúdo diferente quando apresentado corretamente; não torna permissões administrativas inocuas.

Há um risco já observado na role `rhcursos-email-deployer`: sua política existente permite gerenciar políticas inline em roles `rhcursos-email-*`, inclusive potencialmente nela própria. **A nova política não constitui isolamento contra um titular malicioso capaz de ampliar seus próprios privilégios.** Não será alterada essa permissão fora do escopo. Separar executor e publicador com boundary/SCP/controle de IAM efetivo seria reforço administrativo distinto, sujeito a revisão; não está implementado nem pressuposto.

Mesmo um documento fixo executa Python/binários do host. Host ou ferramentas comprometidos, código alterado da imagem/base e permissões agregadas continuam riscos. O roteiro não lê PII/segredos, mas cria processos e registros SSM, pode consumir CPU/atualizar atime e observa dados sujeitos a corrida. Não equivale a contenção, autenticação de head ou prontidão.

## Fluxo proposto — comandos ainda não executados

Usar região `us-east-2`, perfil de identidade autorizado, `AWS_IGNORE_CONFIGURED_ENDPOINT_URLS=true`, `AWS_MAX_ATTEMPTS=1`, `AWS_PAGER=''`, saída JSON e timeouts. Não conceder acesso nem criar documento sem aprovação específica destes artefatos.

1. **Pré-publicação:** conferir STS/conta/role, hashes locais e `GetDocument`/`DescribeDocument` do nome exato. Se já existir, não sobrescrever, excluir ou atualizar: comparar metadados/conteúdo e tratar como reconciliação de uma tentativa registrada. Ausência só é aceita com resposta válida InvalidDocument/ausência esperada, nunca AccessDenied/timeout.
2. **Publicação autorizada:** registrar intenção local com nome/ARN/hash/identidade antes de `aws ssm create-document --cli-input-json file://infra/aws/candidates/inspection/ssm-host-metadata-create.json --profile <publicador-autorizado> --region us-east-2 --output json --no-cli-pager --no-cli-auto-prompt`. O perfil publicador é uma escolha administrativa ainda pendente; não trocar automaticamente para default/root. Nenhuma policy de IAM é aplicada por esse comando.
3. **Conferência:** observar status Active, Owner `620444453976`, DocumentType Command, formato JSON, versão 1, LatestVersion/DefaultVersion 1, VersionName `v1-` seguido do SHA local, TargetType `/AWS::EC2::Instance`, nenhuma dependência/anexo e Parameters vazio. Conferir `GetDocument --document-version 1 --document-format JSON`: JSON estrutural exatamente igual ao arquivo, incluindo string integral de runCommand. Conferir DescribeDocument antes/depois e a igualdade do hash SHA256/CreatedDate/identidade; qualquer diferença bloqueia. Guardar respostas saneadas como evidência.
4. **Vincular request:** somente depois dessas verificações substituir o placeholder DocumentHash no template pelo Hash AWS verificado, mantendo DocumentHashType `Sha256`, DocumentVersion `1`, Parameters `{}` e a instância fixa. Registrar o novo hash do request final. O placeholder atual é intencional: publicar localmente não atesta hash/estado AWS.
5. **Executar após autorização:** `aws ssm send-command --cli-input-json file://<request-final-verificado.json> --profile rhcursos-email-deployer --region us-east-2 --output json --no-cli-pager --no-cli-auto-prompt`. Revalidar STS, hash do arquivo e GetDocument/DescribeDocument imediatamente antes. Nunca adicionar parâmetros, escolher outra versão, usar AWS-RunShellScript ou remover DocumentHash para contornar erro.
6. **Acompanhar mesma invocação:** guardar CommandId e consultar `aws ssm get-command-invocation --command-id <id-retornado> --instance-id i-088289af2e249c75e --plugin-name inspectMetadata --profile rhcursos-email-deployer --region us-east-2 --output json --no-cli-pager --no-cli-auto-prompt`. Não reenviar em caso de timeout/resposta perdida. Sem CommandId confiável, pausar para reconciliação administrativa. Resultado desconhecido não autoriza limpar recursos ou declarar sucesso.

Os placeholders são lacunas explícitas de publicação/identidade/resposta futura; não são valores a inventar. Nenhuma chamada AWS de recurso foi feita neste recorte: somente referência pública e CLI `--generate-cli-skeleton input`, que confirmou os campos suportados na versão local 2.36.28.

## Retirada após uso, mediante aprovação explícita

Após invocação terminal e evidência preservada, retirar a política temporária de execução pelo nome exato aprovado, conferindo antes sua igualdade ao documento autorizado e preservando todas as outras políticas. A leitura de resultado pode permanecer até a captura final; não revogar no meio de uma execução incerta. Depois, se aprovada a retirada do recurso, o publicador/administrador confere novamente nome/ARN/hash/CreatedDate/versão e executa `aws ssm delete-document --name <nome-exato-acima> --document-version 1 --profile <administrador-autorizado> --region us-east-2 --no-cli-pager --no-cli-auto-prompt`.

Não usar `--force`, não excluir associações, não limpar histórico SSM/CloudTrail, não remover política de leitura Posta previamente aprovada e não recriar o nome após exclusão como se fosse o mesmo recurso. Se houver versões/associações/conteúdo inesperados ou exclusão de versão recusada, parar para revisão. A remoção não impede que uma invocação já admitida termine, por isso exige terminal confirmado e ausência de outras tentativas iniciadas por este fluxo. Não foi concedida nem executada qualquer remoção.

## Validações e limites

Documento/request/policies foram validados localmente por estrutura: nenhum parâmetro, um passo fixo, sem interpolação SSM, payload idêntico ao pacote anterior, versão numérica, escopos exatos e hashes. A CLI local confirma suporte a Content, DocumentVersion, DocumentHash/HashType e DeleteDocument. Os 32 testes do inventário/relógio do pacote original permanecem evidência local anterior. Não houve publicação, simulação IAM, prova no agente Linux, execução remota, ACK ou envio.
