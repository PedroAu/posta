# P1 MAIN — preflight AWS somente leitura, 04/12/2026

**Coleta:** 04/12/2026, 11:19:44 UTC. Base local `cfe504f`, pacote de decisão [P1](source-p1-approval-package-20261203.md). Conta esperada `620444453976`, região `us-east-2`, instância `i-088289af2e249c75e`. Nenhum recurso AWS ou arquivo do host foi alterado; não houve `SendCommand`, abertura do SQLite, cleanup ou envio.

## Autenticação e identidade

AWS CLI `2.36.28`. O usuário autorizou `aws login --profile rhcursos-email-deployer`, mas a CLI recusou esse comando porque o perfil é `AssumeRole` e usa `source_profile=default`. Sem modificar a configuração da role, executei o login autorizado no perfil de origem `default`; o navegador concluiu como usuário IAM `rhcursos-deployer-login` da conta esperada. `sts get-caller-identity` confirmou:

- `default`: `arn:aws:iam::620444453976:user/rhcursos-deployer-login`;
- `rhcursos-email-deployer`: `arn:aws:sts::620444453976:assumed-role/rhcursos-email-deployer/...`.

As consultas abaixo usaram **somente** a role `rhcursos-email-deployer` com `AWS_MAX_ATTEMPTS=1` e sem pager. O login renovou credenciais locais; não concedeu permissões AWS novas.

## Leituras atuais

| Consulta | Resultado observado |
| --- | --- |
| `ec2 describe-instances` da instância exata em Ohio | Uma instância `running`, instance profile `posta-host-InstanceProfile-igiSEwWjPKgM`. |
| `ssm describe-instance-information` da instância exata | Uma instância Linux `Online`, agente `3.3.5390.0`. |
| `iam list-role-policies` da role exata | As mesmas nove policies inline do preflight de 03/12; `PostaSourceP1Publisher6b5e2e08` e `PostaSourceP1Runner6b5e2e08` ausentes. |
| `iam get-role-policy` sequencial para as nove | Soma JSON compacta **8.583** caracteres; candidatos locais **379 + 584 = 963**; projeção **9.546/10.240**, folga **694**. |
| `ssm describe-document` para `PostaSourceP1Snapshot-9bec6eb8e2263ff7` | `AccessDeniedException` por falta de `ssm:DescribeDocument` nesse ARN. |
| `ssm describe-document` para `PostaSourceP1Reconcile-fee1e6b326c8c423` | `AccessDeniedException` pela mesma falta de permissão. |

Comprimentos observados por nome: `PostaCutoverReadMetadata` 968; `PostaHostCompactPublisher97375e5e` 319; `PostaHostCompactRunner97375e5e` 774; `PostaHostMetadataPublisher716d356c` 312; `PostaHostMetadataRunner716d356c` 760; `PostaSourceP0Publisher44cacac7` 506; `PostaSourceP0Runner44cacac7` 772; `rhcursos-email-deploy` 2.570; `rhcursos-sales-reactivation-extension` 1.602. O cálculo usou `len(json.dumps(PolicyDocument, ensure_ascii=False, separators=(',', ':')))` sem registrar os documentos completos.

## Decisão e limites

Identidade, alvo e quota projetada coincidem com [03/12](source-p1-readonly-preflight-20261203.md). A presença ou ausência dos **documentos SSM** continua desconhecida: `AccessDenied` não equivale a `InvalidDocument`. O [pacote P1](source-p1-approval-package-20261203.md) permanece apresentável para autorização específica; se aprovado, repetir STS/IAM/EC2/SSM e aplicar somente a policy Publisher exata antes de conferir ambos os nomes com `GetDocument`/`DescribeDocument`. Qualquer presença ou resposta inconclusiva bloqueia a criação e o `SendCommand`.

`python3 scripts/build-source-p1-package.py` em modo check passou; SHA-256 dos documentos locais permanece `9bec6eb8e2263ff77d00be9bbb438cd5143f8ca2e4e174a5a1e073e2699ceabd` e `fee1e6b326c8c423ca35bb25f62f1df356c21e877126ebd46f51a7e74252576c`. Esse check não verifica o host. Runtime, livre, tamanhos e identidades atuais de DB/WAL/SHM, staging, exclusão de escritores, frescor e autoridade não foram observados. `executionReady:false` e `migrationSourceEligible:false` permanecem.
