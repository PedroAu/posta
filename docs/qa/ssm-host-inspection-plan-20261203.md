# Inspeção interna do Posta via SSM — pacote para aprovação

**Preparado; nenhum comando executado no host.** Alvo único `i-088289af2e249c75e`, conta `620444453976`, Ohio `us-east-2`, perfil `rhcursos-email-deployer`. O [inventário AWS posterior](aws-read-policy-application-20261203.md) observou EC2 running e SSM Online. Isso não comprova os processos, banco ou serviços internos.

Este pacote atende à etapa de inventário do [plano de produção](../implantacao-posta-producao.md), reutilizando o coletor existente cujo SHA permanece `99efe0eef08202b090b32da5367ef7a8d4859a7eec28d41377f395060f2e0b01`. Não instala geração, migração, seleção ou serviço. A única escrita inevitável da futura execução é o registro operacional do próprio SSM: comando, script temporário do agente e resultado. Não se promete ausência de logs, atualização de atime ou processos de inspeção; nenhum arquivo da aplicação será deliberadamente alterado.

## Conteúdo revisável

- [Request SSM completo](../../infra/aws/candidates/inspection/ssm-host-metadata-request.json): AWS-RunShellScript versão 1, instância fixa, sem targets por tag, timeout de entrega 60s, execução 240s, concorrência 1, zero erros tolerados, sem saída adicional S3/CloudWatch.
- [Complemento de metadados](../../infra/aws/candidates/inspection/host-metadata.py): paths e campos públicos fixos.
- Fontes reutilizadas, sem modificações: [inventário do host](../../scripts/posta_host_inventory.py) e [consulta do relógio Linux](../../scripts/posta_supervisor_clock.py).
- [Manifesto de hashes](ssm-host-inspection-plan-20261203-hashes.json): bytes do request e de cada fonte. O request contém essas fontes comprimidas/base64, verificadas por SHA e carregadas somente em RAM; a codificação reduz o tamanho do request, não substitui a revisão dos arquivos legíveis. Python isolado `-I -B`; nenhuma dependência transferida ou instalada no host.

O complemento é candidato de inspeção, não código incorporado à aplicação. O relatório é limitado a 20.000 bytes para evitar tratar saída truncada do SSM como resultado completo; excesso retorna somente erro explícito. Comando indisponível, material divergente, timeout ou falta de permissão produzem desconhecido ou falha. Nenhum resultado pode tornar `ready:true`.

## Leituras exatas e alcance

| Pergunta | Consulta preparada | O que não conclui |
|---|---|---|
| Processos e containers | `docker ps --all --no-trunc --format '{{.ID}}'`; inspect projetado somente ID, State.Pid, RestartPolicy.Name; scan limitado de `/proc` e correspondência de inodes do banco/WAL/SHM | Não lê Env, Cmd, argumentos, descritores de conteúdo ou segredos; corridas e namespaces podem esconder processos |
| Serviços | `systemctl show` com propriedades exatas LoadState, ActiveState, SubState, UnitFileState, MainPID e ControlGroup (este último reduzido a boolean no resultado) | Não lê unit completa, ExecStart, Environment, journal ou configuração |
| Papéis observados | Legados posta/docker/backup; supervisor, coordinator, receiver, worker, receiver.socket, system-posta.slice; application, provider-diagnostics e sns-certificate | Ausência não prova que não há outro processo equivalente; não executa stop/start/restart |
| Banco e WAL | Stat/metadados dos paths fixos `/opt/posta/data/posta.sqlite` e `/var/lib/posta-intake-coordinator/main.sqlite`, respectivos `-wal/-shm`, mount e processos associados | São dois candidatos conhecidos; nenhum é escolhido automaticamente como banco ativo |
| Seleção MAIN | Leitura NOFOLLOW por diretórios protegidos de `/var/lib/posta-main-checkpoint-migration/selection.json`, `rebuild-evidence.json`, `migration-plan.json`; somente campos públicos tipados, SHA e identidade física | Selection contém a gênese selecionada, não necessariamente head atual. Não verifica MAC/assinatura ou autoridade remota |
| Schema/catálogo | `targetSchemaHash`, `targetIndexCatalogHash` e `targetGenesisRoot` declarados no rebuild; versões source/target do plano quando existente | Não recomputa catálogo nem lê schema_migrations do banco vivo. Declaração não promove 0018 |
| Backup | Estado do timer/service e propriedades Result, ExecMainCode/Status, timestamps monotônicos da última execução | Success de unit não prova objeto S3, cobertura WAL, integridade ou restauração; não dispara backup |
| Relógio | Estado das units chronyd/timesyncd mais `adjtimex(modes=0)` pelo módulo existente, boot/monotonic/realtime/erro kernel | Não altera relógio; amostra única não prova precisão UTC externa nem continuidade/AC9 |
| Entradas | Inventário de portas de `/proc` e estados dos sockets/serviços conhecidos | Não envia HTTP, não lê token, payload, mensagem SNS/SQS ou configuração TLS |

Não ler `production.env`, `/proc/*/environ`, `/run/credentials`, chaves, âncoras com ownerEmail, tabelas de usuários/contatos/sessões/campanhas, arquivos de log ou corpos de mensagens. Os arquivos públicos selecionados são os contratos existentes do publisher e não contêm o material secreto da chave. Só tipos/IDs/digests permitidos chegam ao relatório, nunca o JSON bruto. Não usar `docker exec`, execução de código instalado da aplicação ou o antigo `posta-host-inspect-app.sh` neste pacote.

**Head atual e schema do banco permanecem explicitamente desconhecidos nesta etapa.** Não há abertura SQLite. `immutable=1` sobre banco ativo poderia ignorar WAL, enquanto uma abertura `mode=ro` pode precisar de arquivos auxiliares; nenhum deles será usado para apresentar uma falsa fotografia atual sem efeitos. Se os metadados apontarem uma geração selecionada, a próxima etapa deve usar o contrato de inspeção autenticada/recuperação compatível ou uma cópia consistente sob contenção aprovada, confrontando journal e autoridade atual. Fonte preservada e seleção não constituem fallback gravável. A [decisão de duas rotas 0018](../architecture/nota-migracao-main-v2-0018.md) continua aplicável.

## Permissões: situação e proposta separada

Foi feita **somente leitura IAM** nesta preparação, com STS e list/get das políticas da role. O [registro](ssm-host-inspection-plan-20261203-iam.json) mostra três políticas inline, nenhum attachment gerenciado e nenhuma declaração Allow que corresponda a `ssm:SendCommand` ou `ssm:GetCommandInvocation`. Não houve tentativa de SendCommand, simulação IAM, ampliação automática ou teste de execução. Essa inspeção das políticas visíveis não é prova integral de toda a avaliação IAM/SCP/boundary.

A [política candidata SSM](../../infra/aws/candidates/access/posta-host-inspection-ssm-policy.json), **não aplicada**, contém somente:

1. `ssm:SendCommand` nos ARNs `arn:aws:ssm:us-east-2::document/AWS-RunShellScript` e `arn:aws:ec2:us-east-2:620444453976:instance/i-088289af2e249c75e`.
2. `ssm:GetCommandInvocation` em `Resource:"*"`, pois essa ação não oferece restrição por recurso, com condição `aws:RequestedRegion=us-east-2` em ambas as declarações. Isso também permite consultar resultados de outros comandos regionais cujo ID seja conhecido; o procedimento utilizará somente o ID retornado nesta execução. [Referência de autorização SSM](https://docs.aws.amazon.com/service-authorization/latest/reference/list_ssm.html).
3. `ssm:GetDocument` somente no ARN AWS-RunShellScript acima, também restrito a Ohio, para conferir a versão 1 antes de enviar o roteiro. Não permite criar ou alterar documento.

**Limite importante da concessão:** SendCommand é capacidade de execução, classificada como escrita pela AWS. O ARN AWS-RunShellScript restringe documento e instância, mas não fixa o corpo do comando nem o hash deste pacote: quem detiver essa permissão poderá enviar outros comandos shell à mesma instância. Portanto esta política não deve ser descrita como IAM “somente leitura”. A proposta permite executar o roteiro revisado; o conteúdo deste roteiro é de leitura. Uma restrição técnica ao roteiro exigiria documento SSM próprio de conteúdo fixo, controle de atualização/versão e nova aprovação de publicação, não implementados aqui. Não inclui StartSession, PassRole, CreateDocument ou permissões de envio/deploy.

## Sequência posterior, ainda não executada

Antes de qualquer chamada, aprovar separadamente a concessão SSM e a execução do **hash exato** do pacote. Confirmar STS/role/conta, EC2/SSM/Ohio, ausência de outra operação de manutenção, conteúdo da versão 1 do documento AWS e hashes locais. Mudança de qualquer fonte/request exige nova revisão. Não adquirir lock, revogar scopes, parar serviço ou iniciar contenção sob autorização de simples inspeção.

Consulta preparatória após aprovação do acesso: `aws ssm get-document --name AWS-RunShellScript --document-version 1 --document-format JSON --profile rhcursos-email-deployer --region us-east-2 --output json --no-cli-pager --no-cli-auto-prompt`. Conferir que o documento executa exclusivamente o plugin shell esperado com os parâmetros `commands` e `executionTimeout`; divergência bloqueia o envio. Essa consulta também não foi executada nesta etapa.

Uma vez autorizada a execução e resolvido o acesso, o comando preparado é:

```sh
aws ssm send-command --profile rhcursos-email-deployer --region us-east-2 \
  --cli-input-json file://infra/aws/candidates/inspection/ssm-host-metadata-request.json \
  --output json --no-cli-pager --no-cli-auto-prompt \
  --cli-connect-timeout 5 --cli-read-timeout 10
```

Executar com `AWS_IGNORE_CONFIGURED_ENDPOINT_URLS=true`, `AWS_MAX_ATTEMPTS=1` e `AWS_PAGER=''`, registrar o CommandId devolvido e consultar **esse mesmo ID**, sem repetir SendCommand se a resposta for incerta:

```sh
aws ssm get-command-invocation --profile rhcursos-email-deployer --region us-east-2 \
  --command-id '<CommandId retornado>' --instance-id i-088289af2e249c75e \
  --output json --no-cli-pager --no-cli-auto-prompt \
  --cli-connect-timeout 5 --cli-read-timeout 10
```

Não substituir o placeholder por ID histórico. Polling bounded do mesmo comando até terminal; InvocationDoesNotExist inicial pode ser propagação, não autorização para reenviar. Resposta de envio perdida sem CommandId exige reconciliação administrativa, não nova tentativa cega. Não listar/ler comandos de outros operadores. Timeout/falha/JSON truncado deixa a inspeção inconclusiva. Registrar identidade, requestSHA, CommandId, status/exit, saída JSON saneada e horários; não publicar stdout bruto inesperado.

Este trabalho não inclui comando de rollback porque não instala nem altera a aplicação. O SSM mantém seu próprio histórico; não o apagar. Se uma inspeção causar efeito inesperado, interromper o plano e registrar, sem “restaurar” banco ou serviços automaticamente.

## Verificação local deste pacote

Inventário reutilizado: 27/27 testes locais PASS. Relógio reutilizado: 5/5 PASS. AST Python, vínculo entre fontes embutidas e hashes, JSON do request/política e diff-check foram verificados localmente. O complemento novo não foi ensaiado em host Linux neste recorte; sua preparação não comprova execução do SSM. Nenhum comando remoto, implantação, acesso a segredo/PII, ACK ou envio ocorreu.
