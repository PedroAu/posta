# Proposta: provar a origem MAIN antes da migração 0018

Estado: **proposta revisável, não autorizada para execução**. Responsável: @architect, 03/12/2026. Stories 1.1, 0.2 e 1.2. Nenhuma abertura de SQLite, chamada AWS, operação no host ou alteração no main foi realizada ao preparar este documento.

Worktree de preparação: `/private/tmp/posta-prova-origem-20261203`, branch `codex/posta-prova-origem-20261203`, base histórica `9f83533`. Na entrega, main observado `fb7493a`, com evidência SSM integrada em `9cfed57`; integrar por revisão posterior, sem substituir o main pela base desta proposta. O stdout bruto em `docs/qa/ssm-compact-inspection-execution-20261203-stdout.raw.json` foi conferido localmente: 7.026bytes, SHA-256 `774ecba52da710c440aa829a10e01c64666ee5e7fc7411ce34b2d30cc8465b00`, conteúdo parseado igual ao JSON formatado. Essa leitura de artefato não repetiu SSM.

## 1. Decisão e origem da necessidade

O relatório SSM compacto real de 03/12 (`b6190892-b87d-43ba-9865-1c8cc1a49544`) observou `/opt/posta/data/posta.sqlite` em XFS, UID1000/modo0600, e WAL/SHM. Node PID1004410/start_tick70429705 tinha descritores dos três arquivos; seu pai era PID1004378, associado ao container de prefixo `62798bb93b3d`. Outro container, prefixo `066ba8c65740`, correspondia ao Caddy observado. Ambos tinham `unless-stopped`. São identidades históricas para cotejo, não alvos suficientes para comando de parada.

`posta.service` estava active/exited; serviços operacionais novos não foram encontrados. Seleção/rebuild/plan não foram observados e `/var/lib/posta-intake-coordinator/main.sqlite` retornou ancestor_not_observed. O relatório preserva partial_proc_visibility: executáveis desconhecidos não foram classificados como ausentes. Schema, head e autoridade ficaram null; backupRestoreVerified=false. Evidência versionada em `9cfed57`: [relatório SSM](../qa/ssm-compact-inspection-execution-20261203.md), [JSON do host](../qa/ssm-compact-inspection-execution-20261203-host.json) e [stdout bruto](../qa/ssm-compact-inspection-execution-20261203-stdout.raw.json). Esses arquivos estão no main atual, posterior à base histórica desta worktree.

**Decisão:** preparar primeiro uma qualificação diagnóstica da origem em cópia consistente, sem interromper o runtime nem alegar exclusividade. Após classificar a fonte, preparar uma segunda operação, contida, para produzir a fonte elegível à migração. Um backup online consistente não é fence, não prova frescor e não pode ser reutilizado silenciosamente como a fonte final de corte. O inventário sugere runtime legado, mas não prova banco V1 autenticado: pode não existir journal/âncora alguma.

Não executar agora o publisher de migração, o serviço de backup, o deploy nem qualquer bootstrap. O plano atual alcança 0013, o publisher recusa seleção existente e o worker de conversão pressupõe fonte V1. As rotas V1→0018 e MAIN V2→nova geração estão na [nota de migração](nota-migracao-main-v2-0018.md); banco sem âncora/journal não pertence automaticamente a nenhuma delas.

## 2. Pacotes separados e resultados permitidos

| Pacote | Alterações propostas | Resultado máximo |
|---|---|---|
| P0: fixar escopo | Leitura de metadados do host/AWS; fechar IDs completos, mounts, versões, paths e permissões. Sem SQLite. | Escopo conhecido para construir P1; não contenção. |
| P1: diagnóstico da fonte | Abrir fonte SQLite em read-only, produzir snapshot por Backup API em staging privado, inspecionar somente a cópia, restaurar backup em destino isolado; observação de autoridade apenas se existir raiz verificável. | Schema/classificação, consistência, restaurabilidade e comparação diagnóstica datada. `migrationSourceEligible=false`. |
| P2: fonte de corte contida | Janela explicitamente aprovada, impedir reinício/escrita/envio legado, selar nova cópia com WAL, verificar journal/autoridade sob contenção contínua. | Fonte qualificada para um plano exato, se todos os requisitos forem satisfeitos. Nunca admissão/ACK/envio por esta operação. |

P1 não substitui P2. P2 não está autorizado pela inspeção SSM anterior. A execução terá documento SSM próprio sem parâmetros livres, nome/hash/version fixos, política com ARN exato e uma única tentativa registrada. Cada pacote recebe revisão e autorização de seu conteúdo final, não de placeholders. O manifesto JSON adjacente mantém `executionReady:false`.

## 3. P0: alvo e inventário mínimo antes de abrir o banco

Fixos: conta `620444453976`, região `us-east-2`, instância `i-088289af2e249c75e`, perfil administrativo `rhcursos-email-deployer`, source path `/opt/posta/data/posta.sqlite`.

Operações propostas de leitura, com saída filtrada pelo coletor, não shell livre:

- `sts:GetCallerIdentity`; `ec2:DescribeInstances` com InstanceIds contendo somente o alvo; `ssm:DescribeInstanceInformation` com filtro InstanceIds exato. Identidade/estado divergentes encerram a etapa.
- Docker socket local fixo `/var/run/docker.sock`: `docker ps -aq --no-trunc` filtrado por labels `com.docker.compose.project=aws`, `com.docker.compose.service=app` e `com.docker.compose.project.working_dir=/opt/posta/app/infra/aws`; repetir para `caddy`. Exigir um ID completo por papel. `docker inspect --type container --format <projeção fixa>` desses IDs, somente Id/Image/State.Pid/StartedAt/Status/RestartPolicy, labels citadas e mounts relativos ao banco. Não imprimir `.Config.Env`, args gerais, logs, rede com segredos ou compose interpolado.
- `systemctl show --all --property=<lista fixa>` de `posta.service`, `posta-backup.service`, `posta-backup.timer`, `docker.service` e units candidatas conhecidas: LoadState, ActiveState, SubState, MainPID, ControlGroup, FragmentPath, DropInPaths, Restart, NeedDaemonReload e dependências de ativação. Conteúdo de unidade pode ser lido para validação interna, mas apenas digest e campos permitidos saem; não imprimir Environment/ExecStart arbitrários.
- Metadados `/proc` para PID/start_tick/UID/GID/cgroup/namespaces e descritores vinculados por dev/inode, incluindo descendentes e mounts. Distinguir ausência de `/proc/PID/exe` explicada como kernel thread de acesso negado/processo desconhecido. Não ler cmdline/environ por atacado. Se verificar gates, permitir apenas os dois nomes `SEND_ENABLED` e `TEST_SEND_ENABLED` do processo identificado, retornando true/false/unavailable; `docker exec` em novo processo não prova o ambiente do Node em execução.
- `lstat/openat/fstat` sem seguir links da cadeia `/opt/posta/data` e DB/WAL/SHM; boot/mount IDs, uid/gid/mode/nlink/dev/ino/size, espaço livre e flags do filesystem. Identificar versão/hash do Python/SQLite e Node que serão usados; não presumir versão do host pela `.nvmrc` do candidato. Conferir também ausência/presença dos paths públicos de seleção, sem ler chaves.

P0 deve fechar nomes completos e limites de bytes/tempo/espaço de P1. Divergência do antigo PID/inode não é corrupção por si: requer novo pin e revisão do alvo antes da cópia, sem selecionar automaticamente qualquer arquivo encontrado.

## 4. P1: snapshot diagnóstico consistente com WAL

Diretório proposto, exclusivo e previamente inexistente: `/var/lib/posta-source-proof/<package-id>/`, root-owned0700. Os únicos dados novos serão o journal de execução, `source.partial`, `source.sqlite`, cópias de restore e relatórios privados. `<package-id>` será valor fechado no documento assinado por hash, nunca parâmetro do chamador. Arquivos0600 durante construção; snapshot final0444 dentro do diretório0700. Não exportar SQLite para SSM, stdout, Git ou workstation.

Procedimento especificado para implementação/revisão do coletor:

1. Revalidar o subconjunto local explicitamente declarado de P0: boot, cadeia/FDs de origem, mounts, runtimes e cada processo histórico observado (PID/startTick/UID/cgroup/namespaces/exe). No candidato P1 revisto em 03/12, todas as fases usam APIs in-process, sem consultas Docker/systemd nem subprocessos; os roots derivados de P0 são históricos. Docker/systemd atuais e estabilidade da identidade de container permanecem null/unknown. Não declarar P0 integralmente revalidado nem contenção. Pin indispensável ausente/divergente bloqueia antes do claim/SQLite, sem selecionar novo alvo. Prender cadeia de paths/mount/arquivo e guardar identidade da fonte. Recusar symlink, arquivo especial, arquivo substituído e volume inesperado. O wrapper precisa proteger a cadeia e revalidar descritores antes/depois; `source.resolve()` isolado não é contenção.
2. Abrir fonte pelo pathname canônico pinado usando SQLite `mode=ro`, `query_only=ON`, `trusted_schema=OFF`, sem load_extension. Não usar `immutable=1` na fonte viva, não copiar somente `posta.sqlite` com `cp`, não copiar DB/WAL/SHM sequencialmente enquanto há escritor. O leitor deve ver o WAL comprometido pela API SQLite. `mode=ro` não significa ausência de locks ou toda atividade no SHM; esse impacto de coordenação é parte da autorização do pacote.
3. Usar Backup API incremental, destino novo/O_EXCL, 128 páginas por passo e prazo/limite de disco fechados no manifesto executável. Progress callback verifica budget, identidade e cancelamento. Nunca busy-loop ou retry ilimitado; BUSY/LOCKED persistente/timeout/disco insuficiente encerra sem resultado elegível. Não executar `VACUUM`, migrações ou `PRAGMA wal_checkpoint` sobre a fonte.
4. Fechar a conexão de origem assim que a cópia consistente terminar. No destino isolado, conferir integridade e converter apenas o destino a arquivo independente (`journal_mode=DELETE`, se necessário), fechar, fsync arquivo e diretório, publicar o nome final sem sobrescrever existente. Não comparar hash bruto do live `.sqlite` ao snapshot como prova lógica: commits no WAL e mudanças concorrentes tornam essa comparação inadequada.
5. Revalidar identidade do pathname/FD e observar metadados finais. Fonte que mudou enquanto o backup trabalhava pode produzir snapshot consistente, mas a etapa deve declarar `liveSourceAdvanced`/`freshnessUnknown`, sem atribuir ao snapshot a cabeça final do host. Toda comparação de schema/head deve provir do mesmo snapshot, nunca combinar linhas de instantes diferentes.

Reuso candidato: `scripts/backup-sqlite.py` já usa Backup API e publica destino sem overwrite, mas não estabelece fence/frescor, não tem orçamento completo e não substitui o wrapper pinado. `scripts/posta_main_checkpoint_publication.py:backup_contained_source` tem cópia paginada e check de contenção para P2; não fornecer `lambda: True` para adaptá-lo a P1. O executável final ainda precisa ser implementado/revisado e validado com fixtures; esta proposta não o declara pronto.

Fundamento: [Backup API SQLite](https://www.sqlite.org/backup.html), [WAL e leitura readonly](https://www.sqlite.org/wal.html), [opções URI](https://www.sqlite.org/uri.html). Backup consistente é propriedade da cópia; não autenticação ou exclusão de escritores.

## 5. Inspeção da cópia e classificação sem PII

Abrir somente `source.sqlite` selado, nova conexão read-only; conferir hash/identidade antes/depois. `immutable=1` só é admissível no artefato independente selado, nunca no banco/WAL vivo. Suporte de SQLite deve ser validado contra o schema; versão incompatível é motivo explícito, não licença para trocar o runtime arbitrariamente.

Leituras fixas internas: `PRAGMA integrity_check`, `PRAGMA foreign_key_check`, `PRAGMA user_version`, `PRAGMA application_id`, `PRAGMA table_xinfo` de nomes obtidos pelo catálogo interno e `sqlite_schema` ordenado. Para o catálogo, calcular digest de bytes/tipos e comparar com catálogos aprovados; não imprimir DDL desconhecido ou nomes livres (podem conter dados). Integrity/FK retornam PASS/fail/count/reason, nunca mensagens brutas, rowids ou linhas.

Se `schema_migrations` existir com layout reconhecido, validar cadeia de IDs/checksums contra bytes suportados e declarar versão reconhecida/digest, sem aplicar migração. Se ausente ou divergente, distinguir `legacy_schema_unmapped` de schema autenticado. Se tabelas de head/log/checkpoint existirem, identificar seu layout antes de qualquer leitura específica; extrair apenas `(position,version,commitment,snapshot)` e hashes públicos necessários, sem payload do journal.

Classificação obrigatória:

| Classe | Critério | Próximo passo |
|---|---|---|
| `LEGACY_UNANCHORED` | Sem raiz/journal autenticável; inclui banco de aplicação antigo, mesmo com integrity_check OK. | Inventário histórico/ledger e desenho de baseline/bootstrap administrativo com proveniência e reconciliação; NÃO inventar predecessor, HMAC ou gênese. |
| `V1_AUTHENTICATED` | Âncora de origem independente reconhecida, chave provisionada por canal protegido, HMAC/journal completo e compromisso de cópia verificados pelo verificador V1. | Preparar plano source schema exato→0018; P2 ainda necessário. |
| `V2_AUTHENTICATED` | Âncora/journal e checkpoint/árvores/índices reconstruídos com as definições do catálogo antigo, head avançado validado. | Preparar sucessão de geração e novo catálogo; não usar conversor V1. |
| `INCONSISTENT_OR_UNKNOWN` | Falha de integridade/FK, layout inesperado, anchor/key ausente para formato que afirma autenticidade, replay/raiz divergente, visibilidade insuficiente. | Bloquear migração e diagnosticar sem reparar a fonte automaticamente. |

O leitor diagnóstico não procura chaves em `.env`, no banco ou no backup. P0 só identifica referências públicas. A verificação criptográfica, se aplicável, usa canal/paths exatos de provisionamento aprovados em um módulo separado, sem segredo em argv/env/logs. SHA local de chave ou `schema_migrations` sozinho não estabelece raiz confiável.

Contagens agregadas podem incluir apenas tabelas de negócio fixas e aprovadas, sem IDs/emails/tokens/assuntos/HTML/payloads ou amostras. O relatório não precisa dessas contagens para classificar o schema; omitir campos extras por padrão. Verificadores de payload trabalham no processo privado e emitem somente verdicts/digests globais.

## 6. Comparação com autoridade: leitura separada, nenhum bootstrap

Só habilitar se P1 identificou âncora independente e identidade exata de instalação/store/geração/época/policy/tabela. Se faltarem, registrar `authenticatedAuthorityHead:null` com motivo; `DescribeTable ACTIVE` ou tabela vazia não é autoridade inicial nem prova de ausência global.

Operações propostas: STS do observador, `dynamodb:DescribeTable` antes/depois e `dynamodb:TransactGetItems` com a lista fechada de chaves construída pelo contrato de observação da geração de origem. Conta/região/TableId/ARN/key schema/bindings devem coincidir com a âncora. Não usar Scan ou Query exploratórios, não instalar credenciais de escrita no host e não chamar TransactWriteItems/PutItem/UpdateItem/DeleteItem. A role administrativa somente leitura e suas chaves LeadingKeys são fixadas depois da identificação da origem, não adivinhadas agora.

Quando o protocolo exigir witness, usar apenas endpoint de observação autenticado e pinado, desafio novo, assinatura e verificação de continuidade independente; a rota pode usar POST, mas não executa reserve/resolve/genesis. Testemunho ausente/desatualizado/sem continuidade comprovada mantém `authorityAuthenticated=false`.

Comparar exatamente head completo e identidade. `CONFIRMED` com head igual é comparação positiva datada; PREPARED/UNCERTAIN/ABSENT, head avançado/divergente ou resposta perdida bloqueiam elegibilidade. P1 online não possui fence para afirmar que o resultado continua atual; P2 repetirá a observação sob contenção e regras causais existentes.

Não reutilizar `scripts/main-checkpoint-administrative-authority.mjs` `observe-current` sem adaptação revisada: o fluxo atual recebe target/genesis/handover e compara a gênese do sucessor, não resolve genericamente o predecessor com journal avançado. Não adaptar apagando checks ou fornecendo handover fictício.

## 7. Backup e restauração isolada

O exit0 observado do timer não prova conteúdo nem restore. Separar duas provas:

1. **Snapshot novo:** abrir uma segunda cópia descartável do snapshot selado, verificar SHA-256/tamanho e repetir integridade/FKs/catálogo/head/rebuild reconhecidos. Isso prova reabertura/restauração local do artefato, não recuperação de S3 nem operação da aplicação.
2. **Backup externo existente:** selecionar um objeto/version do bucket conhecido `posta-host-storagebucket-utonebke37ib`, prefixo `backups/`, por metadados. `s3:ListBucketVersions` com prefixo exato, se necessário; `HeadObject` e `GetObject` com Bucket/Key/**VersionId** exatos e ChecksumMode ENABLED. Fixar esses valores no subpacote depois da leitura; não reutilizar o objeto de novembro como “latest”. SSE-KMS exige somente `kms:Decrypt` da chave identificada, com escopo/contexto revisados. Baixar para staging privado no host, nunca stdout/workstation, e validar checksum de objeto completo, versão, tamanho e hash antes de SQLite.

Restaurar o backup em novo arquivo isolado; não substituir DB/WAL/SHM operacionais. Repetir a inspeção. Comparar resultado/head com snapshot atual apenas para declarar atraso ou divergência: backup antigo restaurável não autentica frescor e nunca deve ser promovido por ser íntegro.

Um backup pré-corte remoto novo pode ser necessário em P2; é mutação separada, com `PutObject` para chave única exata e criptografia exigida, seguida de readback pelo VersionId retornado. Não chamar o serviço existente sem revisar os scripts: ele pode fazer upload/pruning e efeitos fora do pacote. Não conceder DeleteObject/DeleteObjectVersion nem executar pruning/cleanup implícitos.

## 8. P2: contenção necessária para fonte elegível

Esta é uma janela com possível indisponibilidade; não parte da inspeção anterior. Pré-requisitos: destinos de ingresso/retentores revisados, SEND_ENABLED/TEST_SEND_ENABLED fechados com evidência do processo, inventário de credenciais/vias SES/SMTP e chamadas em voo, controle administrativo de Docker/systemd, lista completa de writers/automação/mounts e plano de retomada. Sem isso, continuar apenas diagnóstico P1.

Não executar `systemctl stop posta.service` cegamente: o runbook anterior constatou ExecStop=`docker compose down`, que também derruba Caddy. Não usar kill do PID antigo, `chmod` ou `flock` cooperante como prova exclusiva.

Operações candidatas, somente com IDs/configurações atuais pinados em pacote final:

- Arquivar metadados e configuração da unit; instalar o drop-in revisado `infra/aws/cutover/posta.service.d/90-retire-compose.conf` com escrita atômica root-owned; `systemctl daemon-reload`; validar propriedades/hooks/dependências contra `scripts/retire-legacy-app.py:unit_retired`. Se já houver drop-in divergente, abortar sem sobrescrever.
- `python3 <release-pinada>/scripts/retire-legacy-app.py inspect`; após cotejo, `retire --app-id <ID-completo-aprovado> --proxy-id <ID-completo-aprovado>`. O helper realiza apenas `docker update --restart=no <app>` e `docker stop -t 30 <app>` e valida proxy contínuo. Ele não prova sozinho contenção de todos os writers ou envio.
- Suspender `posta-backup.timer` e qualquer automação identificada somente se incluídas no pacote; esperar serviço de backup já iniciado encerrar antes do corte. Não matar backup/cópia em andamento sem procedimento próprio. Guardar estado anterior e impedir reativação pelo controlador de manutenção durante toda a janela.
- Verificar morte de processos/descendentes e ausência de descritores e mapeamentos graváveis sobre DB/WAL/SHM; excluir outros UIDs/processos privilegiados do escopo controlado, paths alternativos e relançamento. Manter autoridade do controlador/fence durante cópia, observação e selagem; perda do controlador ou reboot encerra elegibilidade. Não tratar o fim de um processo SSM como prova de que a contenção continua ativa.
- Bloqueio de vias SES/SMTP e invalidação de credenciais antigas exigem plano específico do inventário. Não usar SG (egress amplo) ou IAM indiscriminados que possam cortar SSM/backup/autoridade. A negação candidata `ses:Send*` no perfil EC2 não cobre SMTP, outras credenciais ou chamadas já iniciadas; conservar/reconciliar resultados incertos.
- Sob essa contenção comprovada, criar **nova** cópia via Backup API e revalidar identidade/guard continuamente, usando o padrão `backup_contained_source`. Parada pode checkpointar/remover WAL; registrar nova identidade final antes da cópia, sem exigir cegamente inodes de P0. Após a fixação do corte, qualquer troca inesperada invalida a fonte.

Repetir inspeção criptográfica e observação causal da autoridade. Fonte preparada para migração deve conter dados históricos completos, sessão/consentimento/supressão, jobs/controle/idempotência e journals reconhecidos, com manifesto de proveniência ligando host/boot, arquivo selado, raiz, schema, head, catálogo, controles e artefatos usados. O source manifest existente exige fonte autenticada; não preenchê-lo com hashes sintéticos no caso legado.

Nenhuma retomada automática em timeout/falha. O pacote final deve definir comando separado de liberação que confirme que não houve migração/handover/seleção, revalide gates fechados e restaure somente estados previamente capturados. Depois de retirada de autoridade ou resultado desconhecido, usar recuperação forward; não religar legado por um trap de shell. A janela pode terminar com serviço indisponível para evitar retomada insegura: isso deve ser aceito explicitamente na execução de P2.

## 9. Envelope AWS/SSM e efeitos permitidos

Cada documento terá um único passo de roteiro fixo e sem parâmetros arbitrários. Não usar AWS-RunShellScript amplo. API de preparação/execução: `iam:GetRolePolicy/ListRolePolicies`; se autorizado, `iam:PutRolePolicy` somente nos nomes novos exatos, `ssm:CreateDocument` nome/hash novos, `ssm:GetDocument/DescribeDocument`, `ssm:SendCommand` documento/version/hash+instância exatos, `ssm:GetCommandInvocation`/`ListCommandInvocations` para reconciliação restrita. As permissões de descoberta/reconciliação devem constar do pacote, sem presumir `ListCommands` existente.

Persistir intento e UUID antes de SendCommand, `AWS_MAX_ATTEMPTS=1` para mutação e nenhuma repetição automática por timeout. Resposta perdida não autoriza segunda execução. Documento contém journal idempotente de fases no staging; pacote previamente iniciado recusa novo snapshot/retirada até reconciliação. Documentos/políticas anteriores não são alterados ou removidos. Logs SSM limitados a relatório compacto, até20.000bytes, com razões explícitas por seção; overflow ou erro deve retornar exit não-zero e `ready:false`.

Não implementar políticas executáveis com ARNs/chaves/IDs placeholders. O arquivo JSON adjacente declara operações e lacunas; não é request AWS nem capability. O coletor final deve ser empacotado com hashes de fonte/runtime e passar QA antes de produzir CreateDocument/SendCommand/policies aprováveis.

## 10. Riscos, evidência e checklist de aceite

Riscos concretos: leitura/backups consomem I/O/CPU/espaço e podem competir com a aplicação; locks/SHM podem ser tocados pelo leitor WAL; uma cópia contém PII, tokens e segredos mesmo que o relatório não os mostre; staging órfão pode sobreviver a SIGKILL; parada pode alterar WAL e indisponibilizar app/descadastro/webhook; operações em voo podem permanecer incertas; alteração de IAM/rede pode perder SSM. P1 não garante zero impacto; P2 não garante zero downtime.

Artefatos públicos permitidos: manifesto de hashes de ferramentas, fingerprint do alvo, resultado compacto de schema reconhecido, integridade/FKs, classificação, status de journal/autoridade, digest/tamanho do snapshot e backup versionado, limites/omissões e motivos. Artefatos sensíveis permanecem no staging root-owned; retenção e cleanup têm ação separada explicitamente aprovada, sem `rm -rf` genérico em finally. Logs de exceções devem ser sanitizados, sem SQL/linhas/parâmetros/chaves.

- [x] Evidência SSM integrada em `9cfed57`; hash bruto, tamanho e igualdade parseada conferidos localmente no main `fb7493a`. Piná-la no manifesto executável futuro.
- [ ] IDs completos, mounts, versões, paths e limites P0 fechados; nada depende de PID antigo ou prefixo do container.
- [ ] Collector P1 implementado/revisado com orçamento, path pinning, saída sem PII e snapshot com commit apenas em WAL exercitado em fixture.
- [ ] Contraprovas: fonte substituída, WAL muda, BUSY, timeout, disco cheio, arquivo/symlink preexistente, schema inesperado, integridade/FK falha, bytes extras sensíveis, overflow, resposta SSM perdida, segunda execução recusada.
- [ ] Snapshot independente reaberto; nenhuma migração/source write/ACK/envio; source diagnostic classificada sem fingir autoridade.
- [ ] Backup externo exato/version/checksum reaberto; distinção explícita entre restaurabilidade e frescor.
- [ ] Se âncora/journal existem, verificadores antigos corretos + observação read-only causal comparados; se ausentes, `LEGACY_UNANCHORED` e migração bloqueada.
- [ ] P2 tem inventário de todos os writers, controle durável de relançamento, ingresso/credenciais/chamadas em voo e retomada explicitamente revisados.
- [ ] Nova cópia P2 sob guard contínuo, prova independente do journal/checkpoint e autoridade atual, manifestos/digests/finalização da selagem conferidos.
- [ ] Decisão final escolhe uma rota de migração suportada; produção, ACK, DeleteMessage e envio continuam falsos.

**Critério final:** P1 concluído permite desenhar o plano de origem correto. Somente P2 integralmente comprovado pode fornecer uma fonte para a migração; divergência, desconhecimento ou falta de autoridade termina fechado. Nenhuma etapa deste pacote habilita envio ou promove as stories.

Rastreabilidade: [ADR-014](decisions/ADR-014-isolamento-servidor-unico.md), [ADR-018](decisions/ADR-018-autoridade-externa-frescor.md), [corte candidato](../qa/story-1.1-host-cutover-candidate-20261109.md), [Story1.1](../stories/1.1.story.md), [Story0.2](../stories/0.2.story.md), [Story1.2](../stories/1.2.story.md). Este documento não altera os contratos nem o aceite dessas stories.
