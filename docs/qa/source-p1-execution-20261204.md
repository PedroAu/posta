# P1 MAIN — execução diagnóstica única em 04/12/2026

**Resultado observado:** uma invocação SSM Snapshot terminou `Success`/código `0` e retornou `diagnosticComplete:true`. A fonte **não** foi promovida: `ready:false`, `migrationSourceEligible:false`. Reconcile não foi necessário nem executado. Não houve cleanup, deploy, ACK ou envio de email. QA independente deu PASS somente para a fidelidade e privacidade deste registro.

## Autorização e preflight

O usuário aprovou especificamente o [pacote P1 exato](source-p1-approval-package-20261203.md): duas políticas inline, dois documentos com SHA-256 fixo, uma chamada Snapshot e no máximo uma Reconcile condicional, sem cleanup. O [preflight somente leitura de 04/12](source-p1-readonly-preflight-20261204.md) e a repetição imediatamente anterior à execução confirmaram STS na role `rhcursos-email-deployer` da conta `620444453976`, instância `i-088289af2e249c75e` `running` e SSM Linux `Online`/agente `3.3.5390.0`. Gerador P1 em modo check e os 11 hashes do manifesto passaram. O gate Node combinado informado pela coordenação terminou 2.187 PASS, zero falhas e 94 skips; os gates locais e QA do candidato constam do [registro de integração](local-integration-gates-20261204.md). A leitura do host atual ocorreu dentro do documento diagnóstico, com precondições fechadas; não foi executada inspeção host adicional.

Antes das políticas P1, a role tinha nove policies inline, **8.583/10.240** caracteres JSON compactos. As duas candidatas somaram 963, projetando **9.546/10.240**, folga 694; os nomes P1 estavam ausentes. Após aplicar a policy Publisher exata, `DescribeDocument` e `GetDocument` de **cada** um dos dois nomes retornaram `InvalidDocument`. `AccessDenied` anterior não foi tratado como ausência.

## Mutações exatas e readback

1. `PutRolePolicy` `PostaSourceP1Publisher6b5e2e08` e depois `PostaSourceP1Runner6b5e2e08` uma vez cada, com os arquivos aprovados. `GetRolePolicy` confirmou conteúdo igual; a releitura de todas as 11 policies somou 9.546 caracteres.
2. `CreateDocument` `PostaSourceP1Snapshot-9bec6eb8e2263ff7` e `PostaSourceP1Reconcile-fee1e6b326c8c423` uma vez cada. `GetDocument` e `DescribeDocument` confirmaram `Active`, `Command`/JSON, proprietário `620444453976`, versões atual/default/latest `1`, conteúdo byte a byte igual aos arquivos aprovados e `Document.Hash`/`HashType=Sha256` iguais aos SHA-256 locais: **`9bec6eb8e2263ff77d00be9bbb438cd5143f8ca2e4e174a5a1e073e2699ceabd`** (33.350 bytes) e **`fee1e6b326c8c423ca35bb25f62f1df356c21e877126ebd46f51a7e74252576c`** (33.313 bytes).
3. STS, EC2, SSM e IAM foram relidos antes do envio, sem divergência. `ListCommands` para o documento Snapshot retornou zero comandos anteriores. Um intento local com UUID `784c2cd1-8f23-4b5b-9c28-e169685ac50e`, packageId e SHA do request foi gravado com `fsync` antes da chamada.

O journal privado persistente está em `/Users/pedroaugusto/.codex/posta-operations/p1-main-20261203-906846c-r1/` (diretório `0700`, arquivos `0600`). O request Snapshot copiado para ele tem SHA-256 `0280342f9e6584170512d5c746e2daae818e0e06a9c6bc72651fa4b400e6ecb9`. O marcador de tentativa foi persistido antes de **uma única** chamada `SendCommand`, com `AWS_MAX_ATTEMPTS=1`, às 11:39 UTC. Resposta inicial `Pending`, CommandId `9973218b-42c9-4cdc-818d-f8d47ccc59e2`. Nenhuma repetição do Snapshot foi feita.

## Resultado da invocação

`GetCommandInvocation` do CommandId, instância e plugin `sourceP1Snapshot` terminou `Success`/código `0`. `ListCommandInvocations` e `ListCommands` trouxeram uma correspondência terminal exata; a segunda leitura da invocação repetiu status, código, stdout e stderr. Stdout sanitizado: **1.847 bytes**, SHA-256 **`be3c563509df69740d64c53cd317f233f0b5124a080f0c86b11cbeb2adfabeaf`**; stderr zero. O formato/allowlist de chaves e uma varredura conservadora de valores não encontraram email, token, SQL bruto ou caminho da origem. Os [hashes dos artefatos privados](source-p1-execution-20261204-hashes.json) permitem re-QA sem publicar a cópia SQLite.

O relatório indicou snapshot e restauração privada de **2.633.728 bytes** cada, com SHA-256 idêntico **`d1950daee932337ba696ff012952629bb6cb904f9540eb153d9f01540c8db1de`**. Integridade e chaves estrangeiras passaram nas duas cópias. `legacy_schema_unmapped` significa somente que o classificador não encontrou no snapshot os três nomes de tabelas V2 que procura (`posta_freshness_head`, `posta_freshness_log`, `posta_main_v2_tree_roots`); não identifica nem mapeia o schema legado. `head:null` é saída deliberada do diagnóstico, não uma leitura que prove ausência de head. `userVersion:0` e `applicationId:0` são os valores observados. `liveSourceAdvanced:true` registra diferença nos metadados de DB/WAL/SHM entre as observações antes/depois, sem provar commit lógico ou alteração de linhas. Essa cópia não é uma fonte atual/autorizada para migração ou disparo.

O próprio relatório mantém `authorityAuthenticated:false`, `freshnessUnknown:true`, `writerExclusionProved:false`, `pathABAExcluded:false`, `externalBackupVerified:false`, `/proc` parcial, Docker/systemd atuais e versão Node desconhecidos. `ack:false`, `activationPermitted:false`, `emailSent:false` e `cleanupPerformed:false`. `subprocessesLaunched:0` é a afirmação do wrapper revisado, não uma auditoria externa de todos os processos. A cópia e a restauração permanecem no staging privado fixo `/var/lib/posta-source-proof/p1-main-20261203-906846c-r1/` para uma decisão de retenção/cleanup separada.

**QA independente em 04/12:** revalidou 11/11 hashes do manifesto, 4/4 fontes, 7/7 hashes privados, permissões `0700`/`0600`, request, políticas/documentos, journal anterior ao único `SendCommand` registrado, resposta terminal e releituras idênticas, stdout canônico e allowlist, integridade/FKs e igualdade snapshot/restauração. Deu PASS restrito à fidelidade e à privacidade deste diagnóstico, após a correção editorial de `legacy_schema_unmapped`, `head:null` e `liveSourceAdvanced:true`; não fez chamadas AWS.

**Próximo gate:** interpretar a fonte limitada e preparar decisão arquitetural separada. P2 requer novo pacote sob contenção e prova própria. Este P1 não habilita agendamento produtivo, envio real ou uso do banco como fonte de migração.

### File List

- `docs/qa/source-p1-execution-20261204.md` (este registro sanitizado)
- `docs/qa/source-p1-execution-20261204-hashes.json` (hashes da evidência privada)
- `docs/qa/source-p1-approval-package-20261203.md` (ponte para o resultado)
- `docs/estado-do-projeto.md` e `docs/stories/1.2.story.md` (estado/checklist)
