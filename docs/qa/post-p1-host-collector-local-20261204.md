# Coletor pós-P1 — incremento local de metadados

**Estado:** `executionReady:false`. Base integrada `a83bc82`; worktree isolada. Nenhuma chamada AWS/SSM, acesso ao host real, abertura do SQLite/backup, alteração de serviço, cleanup ou envio. Este incremento implementa o coletor e fixtures; **não** publica documento SSM, request, policy IAM ou manifesto executável. A [decisão documental](post-p1-readonly-inspection-candidate-20261204.md) continua limitando a futura operação.

## Contrato do coletor

`infra/aws/candidates/post-p1/collector.py` tem paths de produção fixos e nenhum entrypoint. Recebe por injeção o inventário limitado `scripts/posta_host_inventory.py` e as consultas Docker/systemd de `infra/aws/candidates/source-p0/collector.py`; um empacotador futuro terá de fixar seus bytes antes de qualquer documento SSM. Os testes substituem as raízes por uma árvore sintética de Linux. Na produção, somente `SOURCE_DIR=/opt/posta/data` e `PROC_ROOT=/proc` são previstos.

O coletor abre apenas diretórios ancestrais com `O_NOFOLLOW` e usa `stat(..., follow_symlinks=False)` nos nomes DB/WAL/SHM. Não abre esses arquivos nem importa `sqlite3`. O scanner existente de `/proc` correlaciona descritores por `(dev, ino)`, com limites próprios de processos, FDs, bytes e tempo; o relatório limita a 16 linhas relevantes. A identidade de boot, os containers `app`/`caddy` e a cadeia de arquivos são observados antes/depois. Mudança descarta a atribuição dos processos; mtime de diretórios e espaço livre não são usados como falsa prova de troca da fonte. Uma amostra estável não prova exclusão de writers, namespaces externos ou ABA.

Docker recebe apenas `ps` filtrado e `inspect --format` com projeção fixa do P0; o cliente Docker pode receber um objeto interno amplo, mas a saída bruta não é persistida. O novo coletor publica somente o ID da imagem, não seu nome/referência; reduz mounts de banco a tipo/RW/igualdade de path fixo e systemd a estados, PID, hashes de paths/cgroup e dependências Posta permitidas. `Config.Env`, `/proc/PID/environ`, cmdline, logs, conteúdo de FD, `.env`, SQLite e backup não são lidos pelo novo coletor. `SEND_ENABLED` e `TEST_SEND_ENABLED` são sempre `unavailable:environment_not_read`. A saída final é JSON compacto com LF e orçamento de 18.000 bytes; excesso levanta erro fechado sem truncar silenciosamente. Não há wrapper de execução remota ainda; ele deverá traduzir erro/timeout para um código genérico sem mensagem sensível.

O relatório sempre publica `ready:false`, `migrationSourceEligible:false`, `sendPermitted:false`, `externalBackupVerified:false` e `completeHostInventory:false`. A leitura é diagnóstica; não faz contenção, verificação de backup externo ou prova de vias SES/SMTP em voo.

**Revisão arquitetural do coletor:** a primeira versão foi bloqueada porque a projeção de dependências aceitava qualquer nome iniciado por `posta` e ecoava um possível segredo. A correção admite somente nomes exatos de `P0.UNITS`; os demais entram apenas em `otherDependencyCounts`, inclusive nomes `posta*` desconhecidos. `startedAt` agora aceita apenas UTC Docker com data/hora válida e fração de até nove dígitos, publicando forma normalizada ou `started_at_invalid` sem o texto original. Valor inválido impede `identityStableDuringObservation`.

`identityStableDuringObservation` compara apenas cadeia/folhas DB, boot e objetos Docker observados antes/depois; não compara mount, PID raiz/cgroup, todos os writers, ABA nem contenção. Contagem de FDs vinculados ao inode não identifica modo de abertura ou capacidade de escrita. Configuração efetiva de ingresso e envio permanece fora do coletor; os gates runtime seguem `unavailable`. Nenhum desses campos promove a origem ou autoriza envio.

## Evidência local e limites

| Fonte | SHA-256 nesta revisão |
| --- | --- |
| `infra/aws/candidates/post-p1/collector.py` | `48d28d0188d47e15036375a33f34c01b7c541f6e979723bfbbeec63b3a036102` |
| `tests/post_p1_host_collector_test.py` | `2b4b81f9e15a86b1677a845a4ec0b8f02314f65c863490cd5abeb7fb53171a4c` |
| Dependência P0 `infra/aws/candidates/source-p0/collector.py` | `dc8dfbbc9c5f12eaa50cbab98b706296ff13aed7d8a2938d1f181370fd4ca173` |
| Dependência `/proc` `scripts/posta_host_inventory.py` | `99efe0eef08202b090b32da5367ef7a8d4859a7eec28d41377f395060f2e0b01` |

`python3 -m unittest tests.post_p1_host_collector_test tests.source_p0_metadata_test tests.posta_host_inventory_test -q`: **43/43 PASS** em Python 3.14.6 local. As fixtures cobrem segredo em `cmdline`/`environ`/registry, symlink de folha/ancestral, FD desaparecido, namespace parcial, cgroup acima do limite, troca de folha durante a varredura, dependência systemd `postaPRIVATE_TOKEN.service`, `startedAt` malicioso e orçamento de stdout com LF. `ast.parse(..., feature_version=(3,9))` aceitou a sintaxe dos três módulos, mas isso **não** é teste de execução em Python 3.9 nem qualifica o host. Não houve ensaio Docker/systemd real, AWS ou SQLite operacional. Lint/typecheck/npm test integrais pertencem ao gate combinado da integração; não foram repetidos neste incremento local.

## Preflight somente leitura ainda necessário

1. Revalidar `sts:GetCallerIdentity` na conta/role previstas, EC2 `running`, SSM `Online` na instância exata e região Ohio.
2. Recontar policies inline e quota da role via IAM, inclusive nomes/conteúdos atuais; o P1 deixou 9.546/10.240 caracteres compactos, folga histórica de **694**, insuficiente para assumir duas policies novas. Se escolher política gerenciada ou role separada, inventariar limites, permissões e trust específicos. Não sobrescrever/remover P1 para abrir espaço.
3. Conferir permissões de `s3:GetBucketVersioning` e `s3:ListBucketVersions` no bucket/prefixo previstos, com paginação e orçamento definidos; manter chave/VersionId privados e distinguir versão, delete marker e VersionId literal `"null"`. `AccessDenied` ou truncamento é `unknown`. Esta etapa apenas localiza candidatos; não verifica restore.
4. Após decidir a forma IAM, gerar e revisar bytes fechados de Publisher/Runner, documento SSM de um plugin, request sem parâmetros livres/`Targets`/outputs externos, limites, manifesto e hashes. Provar quota e ausência inequívoca do nome SSM **após Publisher**, por `GetDocument` e `DescribeDocument` ambos `InvalidDocument`; readback de versão/hash antes de um possível `SendCommand` único. Retenção do stdout SSM, journal e staging P1 deve constar do pacote.

Somente depois dessas decisões e QA independente o pacote pode ser apresentado para aprovação específica. A execução real, P2, migração e envio continuam fora deste incremento.

### File List

- `infra/aws/candidates/post-p1/collector.py`
- `tests/post_p1_host_collector_test.py`
- `docs/qa/post-p1-host-collector-local-20261204.md`
- `docs/stories/1.2.story.md`
