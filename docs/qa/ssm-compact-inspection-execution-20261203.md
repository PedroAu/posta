# Inspeção SSM compacta executada uma vez — 03/12/2026

**Resultado: inventário parcial obtido; Posta permanece NO-GO para envio real.** A autorização do usuário cobriu exatamente o documento `PostaHostMetadataCompact-97375e5ed276b1b891adfad07e2ca45549b4c523cf1acdb9e0bda27177cc3514`, duas políticas inline com sufixo `97375e5e` e uma execução na instância `i-088289af2e249c75e` em `us-east-2`. Nenhuma remoção, abertura de SQLite, alteração de serviço, deploy, ACK ou envio foi autorizada ou realizada.

## Execução e conferências

- Às 19:12 UTC, STS confirmou a role `rhcursos-email-deployer` da conta `620444453976`; EC2 estava `running` e SSM `Online`. Os 11 arquivos do manifesto local correspondiam aos hashes, inclusive o documento SHA-256 `97375e5ed276b1b891adfad07e2ca45549b4c523cf1acdb9e0bda27177cc3514`. Os nomes das duas políticas novas retornaram `NoSuchEntity` antes da escrita.
- `PostaHostCompactPublisher97375e5e` e `PostaHostCompactRunner97375e5e` foram aplicadas uma vez cada e relidas com conteúdo igual aos arquivos aprovados. As cinco políticas inline anteriores foram comparadas por hash antes e depois; não houve attachment ou ampliação adicional.
- `CreateDocument` criou somente o nome acima. `DescribeDocument` e `GetDocument` confirmaram `Active`, proprietário esperado, versão `1`, `VersionName` fixo, conteúdo byte a byte igual ao arquivo local, hash AWS igual ao SHA-256 aprovado, sem parâmetros ou anexos.
- O request final substituiu apenas `DocumentHash` no template; seu SHA-256 é `7962a9362638c3cca9aa1d4128686c254b0afbf3cb1268703a5264374f8bc951`. A intenção foi persistida antes de uma única chamada `SendCommand`, às 19:15 UTC, com `AWS_MAX_ATTEMPTS=1`.
- CommandId **`b6190892-b87d-43ba-9865-1c8cc1a49544`**: `Success`, ResponseCode `0`, plugin `inspectMetadata`, stderr vazio. O stdout tem 7.026 bytes e SHA-256 `774ecba52da710c440aa829a10e01c64666ee5e7fc7411ce34b2d30cc8465b00`. Uma segunda leitura do mesmo ID confirmou status e hash; não ocorreu reenvio.

Uma releitura adicional de **somente** `GetCommandInvocation` preservou os [bytes exatos do stdout](ssm-compact-inspection-execution-20261203-stdout.raw.json), incluindo a formatação original. O arquivo bruto tem 7.026 bytes e SHA-256 `774ecba52da710c440aa829a10e01c64666ee5e7fc7411ce34b2d30cc8465b00`. O [JSON do host](ssm-compact-inspection-execution-20261203-host.json) foi formatado e ordenado para revisão: seu conteúdo parseado é igual, mas seu hash de arquivo não deve ser usado para reproduzir o hash do stdout bruto. Nenhum novo `SendCommand` foi chamado.

## Observações do host

O relatório `POSTA_HOST_METADATA_COMPACT_V2` contém `ready:false`, `overflowSections:[]` e nenhuma mudança detectada entre as duas varreduras de metadados compartilhados. A ausência de overflow indica apenas que as seções projetadas couberam na saída; o próprio relatório mantém `completeHostInventory:false` e `partial_proc_visibility`.

| Área | Observado | Limite |
|---|---|---|
| Banco existente | `/opt/posta/data/posta.sqlite`, WAL e SHM têm `stat` válido em XFS; um processo Node, PID `1004410`, tinha um descritor para cada um. | Descritores não provam autoridade, exclusividade, head, schema, integridade ou capacidade de envio. Nenhum SQLite foi aberto. |
| Candidato do coordenador | `/var/lib/posta-intake-coordinator/main.sqlite` e arquivos associados retornaram `ancestor_not_observed`. | Não inferir seleção MAIN nem inexistência absoluta fora da visibilidade do roteiro. |
| Seleção pública | `selection.json`, `rebuild-evidence.json` e `migration-plan.json` retornaram `not_observed`. | Sem prova de seleção, gênese ou plano aplicado. |
| Unidades | `posta.service` apareceu `active/exited`; `docker.service` ativo. Unidades operacionais de coordenador, supervisor, receiver, worker, witness, egress e diagnóstico apareceram `not-found`. | `posta.service` sozinho não demonstra o runtime operacional exigido pela Story 1.1. `system-posta.slice` retornou `incomplete_response`. |
| Processos | 139–140 registros observados por varredura; 103–104 classes executáveis indisponíveis, com `partial_proc_visibility`. Nenhum processo com descritor correspondente ao banco foi omitido na projeção. | Omissão zero na projeção não significa inventário completo do host; processos desconhecidos permanecem. |
| Backup e relógio | Último backup observado com `reported_success`/exit `0`; amostra do relógio via `adjtimex` disponível. | Não houve restauração verificada nem prova de clock/fence suficiente para operação. |
| Rede | Portas TCP 80/443 observadas na leitura local. | Não é teste externo de alcance, HTTPS ou recepção SNS. |

`currentDatabaseHead`, `currentDatabaseSchema` e `authenticatedAuthorityHead` permanecem `null` com motivos explícitos (`database_not_opened` e `authority_not_contacted`); `backupRestoreVerified:false`. O relatório permite priorizar investigação do runtime atual e da rota de migração, mas não libera deploy, admissão, ACK, agendamento ou envio real.

## Recursos preservados e evidência

As políticas novas, o documento novo, as políticas anteriores e o documento da inspeção anterior permanecem instalados. Nenhuma política de cleanup foi aplicada. Remoção posterior requer decisão separada, comparação dos documentos atuais e verificação de que não há execução em andamento; a role não tem `ssm:ListCommands` no inventário anterior.

- [Journal da execução](ssm-compact-inspection-execution-20261203.json): preflight, hashes, intenção anterior ao envio, mutações, CommandId e releitura.
- [Request verificado](ssm-compact-inspection-execution-20261203-request.verified.json).
- [Relatório compacto do host](ssm-compact-inspection-execution-20261203-host.json).
- [Stdout bruto exato](ssm-compact-inspection-execution-20261203-stdout.raw.json), preservado para reproduzir o comprimento e o SHA-256 registrados.

Este registro é uma observação pontual de 03/12/2026, não monitoramento contínuo.
