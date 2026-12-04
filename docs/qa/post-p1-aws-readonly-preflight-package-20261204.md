# Pacote candidato — preflight AWS pós-P1 somente leitura

**Estado:** preparado localmente em 04/12/2026, `awsReadExecuted:false`, `executionReady:false` para SSM/P2/envio. Este pacote fixa as consultas de **leitura** para futura revisão/execução específica; nenhum `aws login`, AWS API, host, SQLite, criação/alteração de policy/documento ou cleanup ocorreu nesta preparação. O runner [post_p1_readonly_preflight.py](../../scripts/post_p1_readonly_preflight.py) imprime apenas o plano sem `--execute`; a flag é necessária para realizar chamadas. Não solicitar aprovação de SSM, P2 ou envio a partir deste resultado.

## Alvos e sequência fechada

Perfil `rhcursos-email-deployer`; conta `620444453976`; role esperada `rhcursos-email-deployer`; região `us-east-2`; instância `i-088289af2e249c75e`; bucket `posta-host-storagebucket-utonebke37ib`; prefixo `backups/`. Cada comando do runner acrescenta `--profile rhcursos-email-deployer --region us-east-2 --no-cli-pager --no-cli-auto-prompt --cli-connect-timeout 5 --cli-read-timeout 20 --output json --no-paginate`; `AWS_MAX_ATTEMPTS=1` e prazo externo de 25 s. O runner **verifica** o teto de 2.000.000 bytes de stdout **após** `subprocess.run(capture_output=True)` terminar: isso limita o JSON aceito pelo coletor, não a memória usada durante a captura nem os bytes recebidos pela CLI. `subprocess` usa vetor de argumentos, nunca shell. O runner não chama `aws login`.

| Ordem | Chamada AWS CLI após flags globais | Gate/saída pública |
| --- | --- | --- |
| 1 | `sts get-caller-identity` | Exigir `Account=620444453976` e ARN STS `assumed-role/rhcursos-email-deployer/<sessão>`; nenhum ARN de sessão é publicado. Divergência encerra sem outras chamadas. |
| 2 | `ec2 describe-instances --instance-ids i-088289af2e249c75e` | Uma instância exata `running`; não publicar tags ou user-data. |
| 3 | `ssm describe-instance-information --filters Key=InstanceIds,Values=i-088289af2e249c75e` | Uma entrada exata `Online`, sem `NextToken`; publicar só plataforma/versão do agente. Alvo divergente bloqueia IAM/S3. |
| 4 | `iam get-role --role-name rhcursos-email-deployer` | ARN exato da role, sem trust policy no relatório. |
| 5 | `iam get-account-summary` | Ler `RolePolicySizeQuota` e `AttachedPoliciesPerRoleQuota`; ausência bloqueia estimativa. |
| 6 | `iam list-role-policies --role-name rhcursos-email-deployer` e `iam list-attached-role-policies --role-name rhcursos-email-deployer` | Uma página cada, no máximo 32 nomes; `IsTruncated:true` é `unknown` e encerra, sem concluir quota. Publicar contagens e presença dos dois nomes P1 esperados, não nomes adicionais/ARNs. |
| 7 | `iam get-role-policy --role-name rhcursos-email-deployer --policy-name <nome da lista>` para cada nome, no máximo 32 | Conferir role/nome de volta; decodificar documento se vier URL encoded e somar caracteres do JSON compacto. Publicar somente soma/folga estimada, nunca o documento. A AWS ignora whitespace no limite agregado da role; a estimativa local não reserva quota. |
| 8 | `s3api get-bucket-versioning --bucket posta-host-storagebucket-utonebke37ib --expected-bucket-owner 620444453976` | Publicar `Enabled`, `Suspended` ou `NotConfigured`; campo ausente indica estado nunca configurado, não versionamento confirmado. |
| 9 | `s3api list-object-versions --cli-input-json '{"Bucket":"posta-host-storagebucket-utonebke37ib","ExpectedBucketOwner":"620444453976","Prefix":"backups/","MaxKeys":100}'` | **Uma** página da API S3, no máximo 100 retornos; `--no-paginate` impede a CLI de continuar. `IsTruncated:true`, resposta acima do teto local ou paginação inválida deixam `listingComplete:false`/`unknown`. Os marcadores não são usados neste pacote. |

As flags globais aparecem antes do serviço no comando real, por exemplo:

```sh
aws --profile rhcursos-email-deployer --region us-east-2 --no-cli-pager --no-cli-auto-prompt --cli-connect-timeout 5 --cli-read-timeout 20 --output json --no-paginate sts get-caller-identity
```

`--no-paginate` limita a CLI a uma chamada para a listagem S3; `MaxKeys` é campo do input JSON da API, evitando flags de marcador que a CLI v2 não expõe diretamente. O comando com esse JSON foi validado **localmente**, sem request, por `--generate-cli-skeleton output` (exit 0). A [referência AWS de ListObjectVersions](https://docs.aws.amazon.com/cli/latest/reference/s3api/list-object-versions.html) define `IsTruncated` e os marcadores que este pacote deliberadamente não segue. [GetAccountSummary](https://docs.aws.amazon.com/IAM/latest/APIReference/API_GetAccountSummary.html) fornece as quotas da role; a [regra IAM](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_iam-quotas.html) limita políticas inline da role a 10.240 caracteres agregados e ignora espaços. `--expected-bucket-owner` faz a consulta S3 falhar se a conta dona do bucket divergir, conforme a [CLI S3](https://docs.aws.amazon.com/cli/latest/reference/s3api/get-bucket-versioning.html).

## Privacidade, erros e custo

O stdout contém somente conta/role/alvo fixos, estados, contagens, quotas, motivo genérico e `complete`. Nunca contém chave S3, VersionId, marcador de paginação, ARN de sessão, policy JSON, ETag ou objeto. A listagem distingue `Versions`, `DeleteMarkers` e VersionId literal `"null"`; isso não escolhe um backup restaurável. Os metadados exatos de chave/VersionId observados são gravados **somente** em journal local `0600` sob `~/.codex/posta-operations/post-p1-readonly-preflight/` `0700`, com nome único; o caminho e os valores não são publicados. O journal é necessário para revisão de seleção/versionamento em subpacote separado; sua retenção/remoção não é decidida aqui.

`AccessDenied`/owner divergente, timeout, resposta inválida, paginação incompleta ou limite excedido produzem `complete:false`, razão sanitizada e código não zero. A saída parcial **não prova ausência** de versão, permissão, backup, writer ou serviço. Mesmo `complete:true` significa apenas que estas consultas de metadados terminaram; `executionReady:false`, `migrationSourceEligible:false` e `sendPermitted:false` permanecem. Não há `HeadObject`, `GetObject`, `GetObjectVersion`, download, restore, `SendCommand`, `CreateDocument`, `PutRolePolicy` nem alterações AWS.

O código agenda no máximo uma operação explícita STS, EC2, SSM, GetRole, GetAccountSummary, ListRolePolicies, ListAttachedRolePolicies, GetBucketVersioning e **uma** `ListObjectVersions`; até 32 `GetRolePolicy` (**41 operações explícitas** no teto, antes de falhas). Isso **não é teto de todas as chamadas de rede/AWS**: a cadeia de credenciais do perfil pode renovar sessão ou chamar `AssumeRole`/serviços de autenticação antes das operações, e a CLI pode fazer outras chamadas internas. A futura revisão da autorização e do custo deve inspecionar o perfil/cadeia de credenciais e incluir esses efeitos ou exigir sessão já autenticada antes do runner. A listagem S3 pode gerar cobrança por requisição; não há leitura de bytes do objeto. Valores/preços dependem da [tabela S3 vigente](https://aws.amazon.com/s3/pricing/). A execução deixa apenas o journal privado local e observações registradas pelo provedor.

## Gate local e próximo uso

`python3 -m unittest tests.post_p1_readonly_preflight_test -v`: **9/9 PASS** com respostas sintéticas; cobre plano sem AWS, identidade divergente, sanitização, teto/truncamento da única página S3, AccessDenied, entrada malformada, versionamento não configurado, vetor CLI sem endpoint de ambiente e permissões do journal. Os testes não demonstram limite de memória antes da checagem de stdout. `python3 scripts/post_p1_readonly_preflight.py` sem flag imprime `execution:not_started`; nenhuma API é chamada. O teste não demonstra permissões reais, quota atual ou backup restaurável. Antes da futura leitura, revisar estes bytes/limites, confirmar a sessão IAM e a autorização específica de consulta com sua cadeia de credenciais; não transferir autorização P1 para SSM/P2. Depois da leitura, revisar o journal privado sem copiá-lo ao repositório e decidir separadamente o pacote executável de inspeção host.

| Fonte local | SHA-256 |
| --- | --- |
| `scripts/post_p1_readonly_preflight.py` | `9f4d10f54f2d506ddb20ecc37de51f99d60fbe225444ec9253856f9fa422feaf` |
| `tests/post_p1_readonly_preflight_test.py` | `c3172c8a586fc750dfd17f1cbc13a57e9607cef99e681446b6d31be0c362f98f` |

### File List

- `scripts/post_p1_readonly_preflight.py`
- `tests/post_p1_readonly_preflight_test.py`
- `docs/qa/post-p1-aws-readonly-preflight-package-20261204.md`
- `docs/stories/1.2.story.md`
