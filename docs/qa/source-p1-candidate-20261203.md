> Histórico do freeze `1b7367f`, posteriormente BLOCK por arquitetura. Para os novos bytes e correções B1/B2, consultar `source-p1-remediation-20261203.md`; os resultados abaixo não aprovam o candidato revisto.

# P1 MAIN — candidato exato, ainda não autorizado

Preparação @data-engineer, Story1.2, em `/private/tmp/posta-source-p1-envelope-20261203`, branch `codex/source-p1-envelope-20261203`, base `906846c60382af7ec6c8896481eb8594434c9e0d`. Deriva do [runbook de origem](../architecture/pacote-prova-origem-main-20261203.md) e do [P0 observado](source-p0-execution-20261203.md), integrado em `68c0f46`. A comparação somente por leitura com main `7407304` confirmou os mesmos bytes de núcleo, inventário, coletor P0, evidências de host/stdout e runbook; ver `source-p1-main-reconciliation-20261203.json`. Não houve rebase nem alteração de payload por esse cotejo.

**Estado: candidato para @architect e @qa; `executionReady:false`.** Não houve AWS API, execução SSM, abertura do banco real, criação de staging no host, migração, mudança de serviço, cleanup ou envio. Consultaram-se apenas artefatos locais e documentação pública AWS. As únicas bases abertas nos testes são fixtures temporárias sintéticas.

## Conteúdo fechado

Gerador determinístico: `scripts/build-source-p1-package.py`. Sem flags de execução externa: `--write` só gera arquivos locais e sem essa flag verifica igualdade dos bytes. Núcleo `scripts/diagnostic_sqlite_snapshot.py` permanece inalterado; wrapper novo `scripts/posta_source_p1_envelope.py`.

| Documento candidato | Versão | SHA-256 do conteúdo local | Bytes |
| --- | --- | --- | --- |
| `PostaSourceP1Snapshot-33501fe099564acb` | 1 | `33501fe099564acb3b859ebdd644be3f6793101917d0f58362a26170ab24594e` | 32286 |
| `PostaSourceP1Reconcile-8baa69d5d31f63a0` | 1 | `8baa69d5d31f63a04ce9404289b84d5698d25efa4bcef836ec03c0bbcb165fcf` | 32249 |

Os dois documentos têm um passo `aws:runShellScript`, nenhuma entrada livre e bundle comprimido com hash global e hashes individuais conferidos antes do uso. A conta é `620444453976`, região `us-east-2`, instância única `i-088289af2e249c75e`, role/perfil `rhcursos-email-deployer`. Os requests candidatos contêm hash local exato, versão literal1, instância exata, Parameters vazio, MaxConcurrency1, MaxErrors0 e CloudWatchOutputEnabled=false; sem S3 output ou ServiceRoleArn. **Não são requests já verificados pela AWS.** Após publicação autorizada, GetDocument/DescribeDocument devem demonstrar proprietário/Active/Command/versão1/conteúdo e SHA idênticos. Divergência bloqueia; não substituir silenciosamente o hash candidato pelo hash recebido. [Semântica de DocumentHash/Version](https://docs.aws.amazon.com/systems-manager/latest/APIReference/API_SendCommand.html).

O shell confere o hash P0 de `/usr/bin/python3` antes de executar Python `-I -B`; o preflight compara Python3.9.25, SQLite3.40.0 e o hash de `_sqlite3` observados no P0. Isso não autentica toda a cadeia de bibliotecas dinâmicas ou administrador do host. O teste local Python3.12 não demonstra compatibilidade operacional do Python3.9.25 pinado; a sintaxe é compatível, mas qualificação real continua pendente.

## Alvo, efeitos e budgets

Fonte única `/opt/posta/data/posta.sqlite`; staging fixo `/var/lib/posta-source-proof/p1-main-20261203-906846c-r1/`. O parent novo e o pacote são root0700; o pacote é criado exclusivamente e nunca reutilizado, mesmo vazio. O wrapper revalida boot, containers completos/mounts, runtime, processo Node relevante, cadeia de diretórios e identidades dev/ino/uid/gid/mode de DB/WAL/SHM antes e depois. Tamanho/mtime podem avançar dentro do orçamento e não são tratados como frescor. Deriva observável de identidade exige novo escopo revisado; não seleciona outra origem.

P0: DB **2.625.536**, WAL **4.124.152**, SHM **32.768**, livres **17.517.928.448 bytes**. DB+WAL+SHM=6.782.456; arredondar duas vezes esse total para potência de2 dá16MiB. Esse cálculo é margem de diagnóstico, não previsão de crescimento.

| Limite fixo | Valor e significado |
| --- | --- |
| DB/WAL observados | Cada um <=16MiB; SHM<=1MiB. Identidades originais exigidas. |
| Snapshot e restore | Cada um <=16MiB lógico, com verificação em etapas. |
| Espaço livre | >=1GiB antes e durante cópia/restore; o P0 tinha aproximadamente17,5GB. |
| Backup API | 128 páginas/passo;90s internos; BUSY/LOCKED encerra, sem retry ilimitado. |
| Restore/reconciliação |30s cada trecho interno; restore é cópia de bytes do snapshot já selado, não outra Backup API da fonte. |
| Limites externos | RLIMIT_FSIZE32MiB por arquivo; AS512MiB; CPU120s; NOFILE128; core dump0; timeout240s, TERM e KILL após5s; plugin SSM270s. |
| Saída |20.000bytes inclusive LF, vocabulário fixo, sem schema bruto/nomes de tabelas/linhas/emails/tokens/exceções. |

Os32MiB por arquivo deixam margem para até128 páginas de64KiB (8MiB) além do limite lógico antes do callback. **RLIMIT_FSIZE não é quota física agregada XFS e não impede consumo por outros writers.** O tempo interno é cooperativo; syscall bloqueada pode ultrapassá-lo, por isso existe timeout externo. Encerramento deixa resultado incerto, sem cleanup ou segundo snapshot. `SQLITE_TMPDIR/TMPDIR/TMP/TEMP` apontam para `tmp/` privado antes da cópia; temporários remanescentes impedem conclusão. Uso dessas variáveis depende do SQLite/runtime pinado e não é contenção do host. Revisar esses limites antes de aceitar impacto operacional.

Arquivos privados permitidos: `00-intent.json`, `01-snapshot.json`, `02-restore.json`, `03-complete.json`, diretórios `snapshot/`, `restore/`, `tmp/`; no snapshot, `run.json`, `source.sqlite`, `complete.json` e nomes `.partial` somente quando incompleto; no restore, `restore.sqlite`. Construção0600, artefatos selados0444, diretórios0700. Não são exportados ao SSM/Git/workstation. O snapshot contém dados sensíveis mesmo que a saída não os mostre.

## Sequência e interpretação

1. Coletar novamente metadados P0, comparar pins e budgets; sem SQLite até a validação. O coletor existente pode recusar fonte que muda durante sua própria observação. Isso é falha fechada, não prova de corrupção.
2. Criar claim exclusivo, gravar intento/manifesto de execução com fsync. Criar diretórios privados. A primeira tentativa que criar o claim reserva esse pacote; nenhuma segunda tenta Backup API.
3. Chamar o núcleo uma vez: origem mode=ro/query_only/trusted_schema=OFF, WAL pela Backup API; sem immutable na fonte, cp do live, checkpoint, VACUUM ou migração. Leitura SQLite pode coordenar locks/SHM e alterar/criar sidecars em condições do runtime; não se promete ausência de impacto na aplicação.
4. Núcleo sela snapshot, verifica integridade/FK, calcula catálogo tipado/hash e publica marker por último. A classificação é conservadora: `legacy_schema_unmapped` ou `UNKNOWN_REQUIRES_VERIFICATION`, sem fingir V1/V2 autenticado.
5. Conferir runId/runSha256/marker/snapshot; copiar somente bytes do snapshot selado para restore exclusivo, conferir hash/tamanho, abrir restore readonly/immutable e repetir integridade/FK; fechar e conferir bytes novamente.
6. Reobservar pins/identidades P0 e publicar conclusão fsync. Reconciliar registros/hash/runId/restore antes de renderizar saída. `diagnosticComplete:true` não muda `ready:false`, `migrationSourceEligible:false`, `authorityAuthenticated:false` ou `freshnessUnknown:true`.

Limites obrigatórios: `/proc` parcial (P0 tinha104 executáveis indisponíveis); não há inventário completo nem exclusividade de escritores. `publicSelectionPaths.reason=ancestor_not_observed` é desconhecimento observado, não prova de ausência universal. Node.version permanece null; nenhum `docker exec node --version`. Pathname SQLite e checagens antes/depois não eliminam ABA nem troca entre observações; root/same-UID pode adulterar artefatos. Sem raiz independente reconhecida, não há leitura de chave, HMAC/journal, autoridade Dynamo/witness, baseline ou gênese inventada. Fonte final de migração exige P2 e nova cópia sob contenção comprovada. Backup externo/S3 não pertence a este pacote.

## IAM e preflight posterior à autorização

Dois payloads PutRolePolicy novos, nomes exatos em `put-publisher.json`/`put-runner.json`; não alteram nomes anteriores. Publisher concede CreateDocument/GetDocument/DescribeDocument apenas nos dois ARNs novos. Runner concede SendCommand somente nesses documentos e na instância exata. GetCommandInvocation/ListCommandInvocations/ListCommands precisam Resource `*`, limitados por `aws:RequestedRegion=us-east-2`; a API de leitura não oferece escopo IAM por CommandId. Filtros de instância/documento/janela são disciplina de execução, não restrição IAM equivalente. [Referência oficial de ações/recursos](https://docs.aws.amazon.com/service-authorization/latest/reference/list_ssm.html).

Nenhum grant novo para RunShellScript genérico, SSH/SessionManager, S3/KMS, DynamoDB, SES, PassRole, UpdateDocument/DeleteDocument ou alteração de serviço. ListRolePolicies/GetRolePolicy e aplicação dos dois PutRolePolicy dependem da autoridade administrativa já existente; os payloads não conferem autoelevação. STS/EC2/SSM discovery também deve ser confirmado no perfil; não se amplia automaticamente.

P0 deixou nove policies inline, soma histórica **8.583/10.240**. Candidatas somam **963** caracteres JSON compactados, projetando **9.546**, folga **694**. Antes de aplicar: inventariar/ler policies atuais, recalcular soma real (incluindo alterações paralelas), provar nomes candidatos ausentes e bloquear se exceder10.240 ou se presença/permissão for desconhecida. Sem apagar policies/documentos antigos para criar espaço. Broad grants preexistentes não são reduzidos por estas policies adicionais; esta análise não afirma least privilege da role inteira.

## Resposta perdida, polling e reconciliação

Antes de qualquer SendCommand futuro: autorização específica dos hashes/documentos/policies/efeitos, STS/alvo online, readback dos documentos, manifesto local e journal durável com UUID local, horário inicial, packageId e SHA do request. `AWS_MAX_ATTEMPTS=1`, uma chamada de snapshot; sem retry automático. SendCommand não recebe token de idempotência neste pacote.

Com CommandId conhecido: GetCommandInvocation para esse ID, instância/plugin exatos e ListCommandInvocations; esperar terminal, preservar stdout bruto/hash/status/código. Sem CommandId: ListCommands com InstanceId exato, DocumentName exato e InvokedAfter/InvokedBefore derivados do journal; percorrer páginas e exigir correspondência única de versão/comment/instância/horário. Não filtrar Status=Pending junto de InstanceId. Zero, múltiplos, AccessDenied, paginação incompleta ou invocação ainda ativa mantêm incerto; não repetir snapshot. [Filtros oficiais](https://docs.aws.amazon.com/systems-manager/latest/APIReference/API_CommandFilter.html).

**Documento Reconcile é ação separada, somente se incluída na autorização específica**, depois de invocação terminal e sem processo do snapshot em andamento. Seu SendCommand também tem intento e uma tentativa; pode reconstruir o relatório de conclusão perdido por leitura de registros/bytes e SHA. Não abre SQLite, não cria arquivos, não reinicia fase e não remove claim. Se snapshot/restore/intent/marker/report/permissions/hash divergem ou faltam, retorna erro sanitizado, mantendo diagnóstico incerto. Marker do núcleo isolado não basta. Não tratar Success/exit0 sem relatório válido como sucesso diagnóstico. Ausência do claim não autoriza repetir SendCommand: pode haver entrega pendente/tardia.

Não há evidência criptográfica contra administrador comprometido: reconciliação atesta coerência dos artefatos privados desse intento, sem autenticar fonte/frescor/autoridade. A autorização de P0 não cobre estas mutações, e o sucesso P1 nunca autoriza P2.

## Cleanup separado

Nenhum cleanup executável, trap destrutivo, TTL ou pruning está incluído. Após revisão das evidências, preparar outro pacote com inventário exato de paths/dev/ino/modo/hash, prova de ausência de processo/invocação em voo, retenção aprovada e remoção explícita apenas dos artefatos deste packageId. Não usar rm -rf, não tocar fonte/sidecars ou backups e não remover policies/documentos antigos. Diretório parcialmente escrito pode sobreviver a SIGKILL; preservar até essa revisão. Uma remoção autorizada futura deve preservar registro externo de que o packageId já foi tentado; não liberar silenciosamente o nome para nova cópia.

## Testes e checklist

- [x] Núcleo inalterado:15/15 macOS e15/15 Linux/Python3.12; WAL-only, limites/ENOSPC/BUSY, troca/symlink, publicação/fsync/marker e transições de sidecar. Logs `/tmp/posta-p1-core-{macos,linux}.log`.
- [x] Envelope:9/9 Linux/Python3.12, sem rede, workspace readonly. Snapshot único de fixture WAL, restore byte-idêntico, saída sem token/email/schema; segunda execução recusada; perda de stdout reconciliável; intento incompleto/restore falho/deriva pós-cópia preservados; symlink/preexistência; allowlist de saída; drift de pins; pacote determinístico/hash/IAM. Log `/tmp/posta-p1-envelope-tests.log`.
- [x] Gerador em modo check, lint (seis infos existentes), typecheck e diffcheck PASS. Sem execução do shell SSM candidato nos testes.
- [x] Comparação das seis fontes/evidências com7407304 byte-idêntica; manifestos preservados.
- [ ] Revisão @architect dos budgets, temporários/path/concorrência e limite de quota física.
- [ ] QA independente do envelope/entry/restore/reconciliação e hashes finais.
- [ ] Gate geral convergido após integração; npm test não foi duplicado nesta worktree Python durante coordenação do pré-push.
- [ ] Autorização específica P1 e reconciliação opcional, com preflight atual/policies/readback/limites revistos.

O pacote continua candidato e pode precisar revisão de bytes após pareceres. Toda mudança de payload exige novos hashes e QA. Nenhum envio, ACK, agendamento produtivo ou fonte elegível é liberado por esta entrega.
