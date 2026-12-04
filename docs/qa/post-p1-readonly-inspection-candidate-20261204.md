# Candidato local — inspeção de metadados pós-P1

**Estado em 04/12/2026:** `executionReady:false`. Esta é uma delimitação para revisão e autorização futura, não um documento SSM executável. A preparação ocorreu em worktree isolada, sem chamadas AWS, SSM, acesso ao host, abertura do SQLite operacional, cleanup, P2, migração ou envio. Os bytes de policy, documento e request **não estão fechados**; portanto nenhum hash, nome novo ou autorização de execução é reivindicado.

## 1. Inventário que já existe

| Frente | Evidência datada | Limite que permanece |
| --- | --- | --- |
| Alvo | P0/P1: conta `620444453976`, `us-east-2`, instância `i-088289af2e249c75e`, role `rhcursos-email-deployer`; EC2 running e SSM Online na execução P1. | Revalidar no instante futuro; estado de 04/12 não é garantia contínua. |
| Runtime | Inspeção compacta de 03/12 observou dois containers com IDs **abreviados** e política `unless-stopped`, `posta.service` `active/exited`, Docker ativo e `posta-backup.timer` `active/waiting`. Unidades operacionais novas consultadas eram `not-found`; `system-posta.slice` teve resposta incompleta. | Sem IDs completos, imagens, labels, mounts, árvore de cgroups, dependências de relançamento, estado atual ou prova de controle administrativo. Não usar PID/ID histórico para parar algo. |
| Processos e banco | P0 viu Node e descritores relacionados ao banco, mas `completeHostInventory:false` e mais de cem classes de executável desconhecidas. P1 fez snapshot/restore íntegros; `liveSourceAdvanced:true` registra só diferença nos metadados DB/WAL/SHM, sem provar commit lógico. | Writers fora do namespace/visibilidade, substituição de path, processos em voo, ABA, autoridade e exclusão contínua seguem desconhecidos. P1 não qualifica a fonte para migração. |
| Ingressos e saída | O código local mantém receiver/coordenador em `503`, sem ACK, Delete ou send. As composições SNS/SQS e replay continuam fechadas para produção. `server/app-core.mjs` condiciona operações a `SEND_ENABLED`; `infra/aws/production.env.example` traz ambos os gates como `false`, mas é só exemplo. | Esse estado do código e do exemplo não prova quais rotas, credenciais SES/SMTP, serviços, timers ou chamadas em voo existem no host. Os valores efetivos `SEND_ENABLED`/`TEST_SEND_ENABLED` do Node atual não foram lidos. |
| Backup | O serviço de backup reportou success/exit 0 em 03/12; P1 registrou `externalBackupVerified:false`. A arquitetura identifica bucket `posta-host-storagebucket-utonebke37ib` e prefixo `backups/`. | Não há nesta evidência VersionId, chave exata, checksum de objeto completo, cifra/KMS, leitura ou restauração remota verificadas. Exit 0 do timer não supre essas provas. |
| Controle AWS | P1 deixou 11 policies inline na role, somando 9.546/10.240 caracteres compactos; políticas e documentos P1 permanecem instalados. | Folga histórica de 694 caracteres; quota, permissões e nomes disponíveis precisam de nova leitura. As policies P1 não autorizam um novo documento. Sem cleanup implícito. |

Fontes: [P0](source-p0-execution-20261203.md), [inspeção compacta](ssm-compact-inspection-execution-20261203.md), [saída sanitizada](ssm-compact-inspection-execution-20261203-host.json), [P1](source-p1-execution-20261204.md), [inventário de ingressos](durable-ingress-operational-inventory-20261203.md), [fronteiras de autoridade](ingress-authority-interface-inventory-20261204.md) e [decisão de origem/P2](../architecture/pacote-prova-origem-main-20261203.md).

## 2. Menor inspeção útil, sem conter nem abrir dados

Fazer **duas observações separadas**, cada uma com saída sanitizada e limite próprio. A primeira usa APIs AWS de metadados sob a role autenticada; a segunda exigiria um novo documento SSM fixo para o host. Nada é executado neste candidato.

1. **AWS:** confirmar STS, EC2 e SSM no alvo exato; ler quota/nome/conteúdo compactado das policies inline sem publicar documentos de política no relatório; consultar o estado de versionamento do bucket e listar **somente metadados** das versões sob `backups/`, com paginação e limite de linhas. Selecionar uma chave/VersionId para revisão posterior, sem assumir `latest`, sem `GetObject`, download ou restore. Se não houver permissão ou a listagem exceder o orçamento, registrar `unavailable`/`truncated`, jamais ausência de backup.
2. **Host:** via documento `Command` sem parâmetros livres e uma única `SendCommand`, coletar somente projeções fixas de Docker (`app` e `caddy` filtrados pelas labels de compose conhecidas), systemd (`posta.service`, `posta-backup.service`, `posta-backup.timer`, `docker.service` e unidades Posta candidatas conhecidas), `/proc` e metadados de arquivo/mount da cadeia DB/WAL/SHM. Vincular PID/start tick/boot ID/cgroup/namespace/UID/GID e FDs aos inodes observados; expor contagens e hashes, não cmdline, ambiente, conteúdo de FDs nem banco. Ler apenas os dois nomes de gates `SEND_ENABLED` e `TEST_SEND_ENABLED` do **processo Node identificado** e classificar `true`/`false`/`unavailable`, sem expor outras variáveis. Inventariar somente a presença e o tipo de caminhos de configuração de envio/ingresso/backup previamente revisados; nenhum segredo, valor, URL/token, corpo de mensagem ou objeto S3 deve ir a stdout.

O inventário de `/proc` é uma amostra com corrida, permissões e namespaces. Leitura inacessível, PID desaparecido, overflow ou mudança de boot/inode tornam a seção parcial. Mesmo uma varredura completa no namespace observado não prova ausência de writers fora dele ou fechamento de chamadas SES/SMTP já iniciadas. Estado `SEND_ENABLED=false` no processo não é revogação de credencial nem bloqueio de rede. O resultado serve para **desenhar** contenção e restauração; não a realiza.

### Efeitos e limites esperados da futura inspeção

- Consultas Docker/systemd/`/proc`, AWS e S3 causam leitura e custo operacional pequeno; podem concorrer com o runtime. A chamada SSM e a publicação do documento/policies alteram o plano de controle e deixam recursos até cleanup aprovado à parte.
- Não usar `docker exec`, `systemctl stop/start/restart`, alteração de timer/restart policy, envio SES/SMTP, `GetObject`, `PutObject`, `DeleteObject`, abertura SQLite, criação de snapshot/backup, leitura de `.env` por atacado, `env`/`ps aux`/logs brutos ou execução de script de backup. Nenhum comando de limpeza ou retry automático.
- Prazo, limite de processos/FDs, limite da listagem de versões, orçamento de stdout e formato de erros sanitizados precisam ser fechados e testados no documento final. Resposta perdida do único `SendCommand` exige reconciliação por CommandId/listagem antes de qualquer outra decisão; não repetir o comando.

## 3. Fronteira IAM/SSM para o pacote final

Esta é a **allowlist de ações e alvos**, não uma política pronta. O documento final deverá publicar JSON compacto com bytes, nome, ARN, SHA-256 e readback exatos, com quota atual provada. Não ampliar para `AWS-RunShellScript` genérico.

| Etapa | Ações mínimas candidatas | Restrição requerida |
| --- | --- | --- |
| Preflight | `sts:GetCallerIdentity`, `ec2:DescribeInstances`, `ssm:DescribeInstanceInformation`, `iam:GetRole`, `iam:ListRolePolicies`, `iam:GetRolePolicy`, `ssm:DescribeDocument`, `ssm:GetDocument` | Conta/role esperadas; EC2/SSM em `us-east-2`, instância exata; IAM role exata; documento novo por nome exato quando fixado. Ações que só aceitam `Resource:"*"` devem usar condições de região/filtro na chamada e validação da resposta, sem alegar escopo ARN impossível. |
| S3 metadados | `s3:GetBucketVersioning`, `s3:ListBucketVersions`, depois `s3:GetObjectVersion` **somente se** um `HeadObject` com VersionId requerer essa permissão e somente para chave/version já fixados em outro subpacote. | Bucket `posta-host-storagebucket-utonebke37ib`; `s3:prefix=backups/` para listagem. A inspeção inicial não lê bytes de objeto: não conceder `GetObjectVersion` agora por antecipação. `HeadObject` versionado, se aprovado depois, usa bucket/key/VersionId exatos; eventual KMS exige revisão própria. |
| Publicação do documento | `iam:PutRolePolicy` na role exata, `ssm:CreateDocument`, `ssm:DescribeDocument`, `ssm:GetDocument` no ARN do **novo** documento fixo. | Policy Publisher e documento ainda a nomear após revisão. Provar ausência inequívoca do nome antes de criar; `AccessDenied` não prova ausência. IAM quota 9.546/10.240 é dado histórico, não espaço reservado. |
| Uma inspeção host | `ssm:SendCommand` limitado simultaneamente ao ARN/version do novo documento e à instância exata; `ssm:GetCommandInvocation`, `ssm:ListCommandInvocations`, `ssm:ListCommands` para reconciliação. | Policy Runner e request sem parâmetros livres, `MaxConcurrency:1`, `MaxErrors:0`, `AWS_MAX_ATTEMPTS=1`, journal local durável antes da chamada. Consultas cujo IAM exige `*` ficam condicionadas a região e conferência estrita de CommandId/instância/plugin. |

**Bloqueios para bytes exatos:** (a) definir e revisar o coletor host, inclusive os paths/units permitidos e como comprovar o ambiente do processo sem vazar valores; (b) conferir se a role consegue ler metadados S3 e se a quota inline comporta Publisher/Runner novos **sem remover** policies P0/P1; (c) fixar limites e compatibilidade no Linux/Python/Node do host; (d) obter QA independente dos bytes e privacidade da saída. Não se deve fabricar nomes/hashes do documento antes desses pontos. Se a quota não couber, redesenhar a autorização como pacote separado; a folga histórica não autoriza sobrescrever policy existente.

Para a quota, comparar explicitamente três desenhos antes de escolher: (1) política gerenciada nova com escopo e limite de anexos conferidos, (2) role separada de inspeção com trust/assume-role e permissão SSM restritos ao alvo, ou (3) cleanup de policies/documentos P1 **em pacote próprio**, após provar que não há comando em andamento e decidir a retenção das evidências. Nenhum deles é autorizado aqui; sobretudo, não sobrescrever, apagar nem reutilizar policies/documentos P1 para caber no limite.

## 4. Gates antes de solicitar autorização específica

- [ ] Revisão @architect/@data-engineer da projeção de Docker/systemd/`/proc`, referências de configuração e cobertura de writers, ingressos e envio; `unavailable` continua explícito.
- [ ] Coletor fixo, testes de fixture Linux para PID/FD desaparecido, namespace parcial, payload sensível, limites e versão do runtime; sem ler SQLite nem backup. Documento/request gerados deterministamente, manifesto de hashes e QA independente.
- [ ] Preflight AWS **somente leitura** datado: identidade, instância/SSM, policies/quota atual, ausência inequívoca do nome SSM após permissão apropriada, S3 versioning/permissões e seleção de metadados com paginação limitada. Qualquer desvio bloqueia antes de policy/documento/SendCommand.
- [ ] Pacote de aprovação com políticas JSON, documento, request, nome/ARN, SHA-256, orçamento de stdout/tempo, efeitos, journal e protocolo de resposta incerta. Aprovação específica do usuário para essas mutações e a única inspeção host; cleanup separado.
- [ ] Fixar retenção do stdout/stderr SSM, do journal local e dos artefatos P1 já presentes no host. Mesmo a saída sanitizada do novo comando é armazenada pelo SSM; o pacote deve dizer por quanto tempo e como conferir/limpar depois sem apagar evidência P1 por acidente.
- [ ] Após eventual execução, relatório sanitizado e QA da fidelidade; preservar `migrationSourceEligible:false`, envio/agendamento fechados. Backup externo só poderá ser chamado **verificado** após subpacote diferente de leitura/restauração isolada de versão exata, com revisão de KMS e dados privados.

O parecer arquitetural de P2 exige ainda exclusão contínua de writers/relaunch, vias SES/SMTP e chamadas em voo, ingresso/retentores, autoridade/journal e plano de retomada. Esta inspeção pode reduzir desconhecidos, mas não promove P1 a P2 e não autoriza migração, ACK, agendamento ou email real.

### File List

- `docs/qa/post-p1-readonly-inspection-candidate-20261204.md`
- `docs/stories/1.2.story.md` (registro documental deste candidato)
