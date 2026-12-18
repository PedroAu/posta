# Plano da conta independente da testemunha (opção C)

18/12/2026 · @architect · Plano; nada criado ou chamado na AWS. Base: decisão de Pedro de 17/12 ([contrato](contrato-prova-ingresso-v1-20261217.md):124) e [ADR-020](decisions/ADR-020-continuidade-independente-witness.md):37.

## 1. Topologia

| Opção | Veredito |
| --- | --- |
| Membro de uma Organization gerida pela conta `620444453976` ou alcançável por ela | Rejeitada. A gestão tem `OrganizationAccountAccessRole` e [SCP não restringe a conta de gestão](https://docs.aws.amazon.com/organizations/latest/userguide/orgs_manage_policies_scps.html) |
| Organization nova | Segunda raiz de gestão, sem ganho |
| **Conta isolada** | **Recomendada** |

- Raiz de Pedro, com MFA físico ou passkey. E-mail e telefone de recuperação fora de tudo que o Posta controla, sem SES ou domínio compartilhados (D2). O cartão pode ser o mesmo.
- Nenhuma credencial, SSO ou pipeline do Posta ou do GitHub alcança a conta (ADR-020:67).
- Nenhuma política de confiança cita `620444453976`. Só o custodiante usa `iam:CreateRole`, `UpdateAssumeRolePolicy` e `AttachRolePolicy`, conferido com o IAM Access Analyzer. Sem SCP, é controle do custodiante, não guarda automática.
- Limite: a separação protege contra o comprometimento do Posta, não contra o custodiante (ADR-020:15).

## 2. Serviço

**API.** Duas funções Lambda, sem API Gateway.

| Função | Operações | Invocador |
| --- | --- | --- |
| `witness-api`, function URL `AWS_IAM` | `observe` assinado ([proof.py](../../scripts/posta_ingress_proof.py):363-399). `open`, aceito só sobre `sealed` com o mesmo vínculo (contrato:50; proof.py:452-458). **Extensão da Story 1.1.2, fora do contrato:** `revocation-query` e `revocation-advance`; o avanço exige a assinatura da autoridade e o recibo anterior ([1.1.2](../stories/1.1.2.story.md):381-382, 409) | Somente a role do Posta |
| `witness-admin`, sem URL | `seed-seal` (contrato:36-42) e `reconcile` | Custodiante com MFA |

O `seal` não fica exposto ao Posta, porque com a credencial do Posta seria possível selar uma geração aberta. O `seal` é manual, feito por quem detém a custódia e nunca pelo supervisor (contrato:36-42). O patch não tem escritor de `seal` (contrato:113).

**`reconcile`.** Só lê ou sela um `open` com o mesmo vínculo: `previousRecordSha256` do `open`, mesmo `localGeneration` e mesma ponta. Nunca grava `open`, reabre selado ou reduz a revisão.

**Armazenamento.** DynamoDB sob demanda, com proteção contra exclusão e sem streams.
- Partições `ingress#<id>` e `revocation#<id>`. Item `head` (`witnessRevision`, `state`, `recordSha256`) e itens `rev#<n>` imutáveis.
- Cada transição é um `TransactWriteItems`: `Update` do `head` condicionado à revisão e ao estado esperados, mais `Put` de `rev#<n+1>` com `attribute_not_exists` ([condicionais](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Expressions.ConditionExpressions.html); ADR-020:53).
- Só a role das Lambdas grava na tabela. Nenhuma role recebe `DeleteItem`. `DeleteTable` e a desativação da proteção ficam restritos ao custodiante com MFA.
- PITR restaura em outra tabela. Trocar de tabela exige sucessão administrativa (ADR-020:68).

**Assinatura.** Uma chave KMS para ingresso. Uma segunda chave, para revogação, é **extensão da 1.1.2**.
- Tipo [`ECC_NIST_EDWARDS25519` com `ED25519_SHA_512` e `MessageType:RAW`](https://docs.aws.amazon.com/kms/latest/developerguide/symm-asymm-choose-key-spec.html). Ed25519 puro, compatível com `ed25519_verify` (proof.py:322-333), nunca `PH`.
- O [`Sign` aceita até 4096 bytes](https://docs.aws.amazon.com/kms/latest/APIReference/API_Sign.html). O pior caso medido de `signed_message` (proof.py:260-262) foi 1875 bytes.
- Administração da chave só pelo custodiante. `kms:Sign` só pela role da Lambda, com `kms:SigningAlgorithm`. `Deny` explícito a outro `aws:PrincipalAccount`.

**Auditoria.**
- CloudTrail multirregião com [validação de integridade](https://docs.aws.amazon.com/awscloudtrail/latest/userguide/cloudtrail-log-file-validation-intro.html), em bucket versionado da conta.
- Só o serviço CloudTrail grava no bucket. A política nega `s3:Delete*` e `s3:PutBucketPolicy` a qualquer principal que não seja o custodiante com MFA (`aws:MultiFactorAuthPresent`).
- A role do Posta não recebe nenhuma permissão na conta da testemunha, logo não tem `lambda:UpdateFunctionCode`, `UpdateFunctionConfiguration` nem `AddPermission`. A política de recurso das Lambdas só concede `lambda:InvokeFunctionUrl` à role chamadora; ela não nega nada, e a ausência das demais permissões é o que a etapa 9 verifica.
- O histórico `rev#` é a auditoria lógica. O `CodeSha256` das Lambdas fica registrado no repositório.

## 3. Acesso entre contas

**Recomendado.** Política de recurso da function URL para o ARN exato de `posta-ingress-witness-caller`, uma role na conta do Posta.
- Dois statements: `InvokeFunctionUrl` com `AWS_IAM` e `InvokeFunction` com `InvokedViaFunctionUrl=true` ([documentação](https://docs.aws.amazon.com/lambda/latest/dg/urls-auth.html)).
**Rejeitado.** Role assumida com external ID. O [external ID serve para terceiros e não é segredo](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_common-scenarios_third-party.html), e daria ao Posta uma sessão na conta.

**Limite residual.** A role chamadora vive na conta do Posta. Quem a assumir pode forjar `observe` e `open`, mas não assinar nem selar. Em `revocation-advance`, resta a assinatura da autoridade. É um limite análogo ao do custodiante (§1).

A credencial fica só com o peer, em arquivo root ([unit](../../infra/aws/candidates/operational-v2/posta-main-checkpoint-preauthorize.service):24-25; contrato:54). O SigV4 é feito com a biblioteca padrão no peer medido.

## 4. Rede

**Extensão do dialer, fora do contrato:** criar um terceiro tipo fixo, `ingress`, no guard e no dialer V2, com usuário, socket e allowlist próprios. Hoje existem só `main` e `dlq` ([dialer](../../scripts/posta-witness-egress-dialer.py):33-50).
- Chamador: `posta-main-checkpoint-preauthorize.service`. Destino: FQDN da URL na porta 443, com TLS fim a fim no peer.
- Prazos compatíveis: peer 20 s (contrato:34), unit 25 s (unit:13-14), dialer 4 s e 35 s (dialer:55-57).
- Sem criar processo ([goal](../goal-posta-primeiro-envio-20261215.md):279), correção que precisa estar implantada (goal:282).

## 5. Rotação e indisponibilidade

**Rotação.** O KMS [não rotaciona chaves assimétricas](https://docs.aws.amazon.com/kms/latest/developerguide/rotate-keys.html), e o manifest aceita uma única chave (proof.py:348-360). Rotação manual: criar K2, publicar a release com o pin de K2, conter as partidas, apontar a Lambda para K2, partir e desabilitar K1. Anual ou por suspeita.

**Indisponibilidade.**

| Opção | Veredito |
| --- | --- |
| A. Fechar sempre: sem observação selada e fresca não há partida (proof.py:402-409), com controle negativo para testemunha indisponível (contrato:97). O 503 não usa rede (contrato:113) | **Recomendada** |
| B. Selo em cache: viola contrato:34 | Rejeitada |
| C. Operar sem o perfil de ingresso, com POST fechado | Complemento de A |

O custodiante (Pedro) reconcilia `open` pendente ou divergências pela `witness-admin`, sem repetição automática ([1.1.2](../stories/1.1.2.story.md):421). **Decisão de Pedro.**

## 6. Custo

Cerca de **US$ 2 a 5 por mês**: US$ 2 das duas chaves KMS, centavos de assinatura e menos de US$ 1 de DynamoDB, Lambda e S3. Preços de 03/12 (ADR-020:73-77), sem nova cotação.

## 7. Runbook

**Cada etapa [AWS] exige autorização explícita de Pedro no chat.** Agentes só preparam artefatos.

| # | Etapa | Quem executa |
| --- | --- | --- |
| 0 | Decisões da §9 | Pedro |
| 1 | [AWS] Criar a conta, a raiz com MFA, os contatos e o e-mail fora do Posta | Pedro, pessoalmente |
| 2 | [AWS] Criar a role `witness-custodian` com MFA e guardar a raiz | Pedro |
| 3 | [AWS] Trail, bucket e alarme de orçamento | D3 |
| 4 | [AWS] Chaves KMS. `GetPublicKey` em 32 bytes base64url e vetor conferido com `ed25519_verify` | D3 |
| 5 | [AWS] Tabela com proteção e PITR | D3 |
| 6 | [AWS] Lambdas de commit revisado, com `CodeSha256` e role mínima | D3 |
| 7 | [AWS] Function URL e política | D3 |
| 8 | [AWS, conta do Posta] Role chamadora e credencial. **Autorização de Pedro nesta etapa** | @devops |
| 9 | [AWS] Negar à credencial do Posta: `kms:Sign`, `PutItem`, `DeleteItem`, `UpdateFunctionCode`, `UpdateFunctionConfiguration`, `AddPermission`, `s3:Delete*`, `PutBucketPolicy`, `witness-admin` e `seal`. Negar também o `reconcile` que reabre um registro selado. **Autorização de Pedro nesta etapa** | @qa com @devops |
| 10 | Publicar a release com a política nova, o pin e a allowlist `ingress` | @dev e @devops |
| 11 | [AWS] Semear o `seal` (contrato:36-42) | Pedro |

## 8. Laboratório possível agora

1. Handler puro, com DynamoDB falso condicional e signer Ed25519 local. Testes contra proof.py: `open` sobre `open`, revisão regressiva, replay, `seal` vindo do Posta e o limite do `Sign` RAW (4096 bytes aceitos, 4097 recusados).
2. Substituto HTTP do handler, usado pelo peer V2 (contrato:176-190).
3. Tipo `ingress` no guard e no dialer, com TLS de fixture em `--network none`.
4. SigV4 com a biblioteca padrão, conferido com exemplos oficiais.
5. Testes de revogação externa ([1.1.2](../stories/1.1.2.story.md):409-422) contra o substituto.

## 9. Decisões de Pedro

1. **D1.** Conta isolada. Recomendado.
2. **D2.** Recuperação da raiz:
   - (a) e-mail pessoal com MFA e celular pessoal (recomendado);
   - (b) domínio separado, hospedado fora da AWS do Posta.
3. **D3.** Etapas 3 a 7: Pedro (recomendado) ou @devops com credencial temporária revogada no fim.
4. **D4.** Região:
   - (a) `us-east-2`, a do Posta (ADR-020:19), com menor latência no prazo de 20 s. A independência é administrativa, não geográfica. A mesma região só correlaciona falhas regionais, que bloqueiam partidas de forma segura. **Recomendada.**
   - (b) Outra região: evita essa correlação, com mais latência e sem ganho de custódia.
5. **D5.** Indisponibilidade A+C.
6. **D6.** Pedro como custodiante. Rotação anual.
7. **D7.** `seal` apenas pelo custodiante na V1.
8. **D8.** Alarme de orçamento de US$ 10 por mês.
9. **D9.** Revogação na mesma conta, com partição e chave próprias. Depende de a Story 1.1.2 admitir a mesma conta. Hoje ela só pede uma "conta AWS independente" ([1.1.2](../stories/1.1.2.story.md):409).
10. **D10.** O primeiro envio usa esta testemunha (políticas 9/10) ou a política 6 (contrato:174)? Se usar, a produção precisa do peer V2 (contrato:176-190), já que a política 9 é recusada com o peer V1 (contrato:112). Precisa também da emissão da política 9 com o pin real (contrato:115), da política 10 (goal:278) e das etapas 10 e 11.
11. **D11.** Segunda pessoa para a custódia se Pedro estiver indisponível:
    - (a) nenhuma: tudo fica fechado até a recuperação pela AWS;
    - (b) fator de recuperação lacrado com uma pessoa de confiança, fora do Posta.
