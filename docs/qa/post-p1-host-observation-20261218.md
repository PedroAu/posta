# Posta | Inspeção somente leitura do host em 18/12/2026

**Produção continua no stack legado. Nenhuma unidade nova do Posta está instalada.** Inspeção autorizada por Pedro em 18/12 (documento SSM somente leitura, permissão temporária de 15 min, limpeza ao final). Reaproveitou o pacote revisado em 15/12 ([pacote](post-p1-host-metadata-package-20261215.md)) sem alterar bytes.

## Execução

| Etapa (UTC) | Resultado |
| --- | --- |
| 17:18:14 | Hashes locais conferidos: documento `74c90b1a…62b9` (37.338 bytes) e as três fontes do manifesto. Política inline inédita `PostaHostMetadataP19bd01cda`, expiração 17:33:14. |
| 17:18:33 | Antes da criação, `DescribeDocument` retornou `InvalidDocument` (nome livre). |
| 17:18:34 | `CreateDocument` devolveu o mesmo SHA-256, versão 1. |
| 17:18:52 | Uma invocação, comentário de correlação aleatório, `Success`, código 0, stderr vazio, 14.486 bytes de saída. |
| 17:18:54–59 | Documento excluído (`InvalidDocument` depois) e política removida (0 ocorrências na listagem). |

Saída bruta guardada só no journal privado do operador (modo 0600), SHA-256 `1165aa11c999a179c904fb95da36daf2accb06824d8a812fb1a1f2c9c72988af`. O histórico do Run Command fica no SSM por até 30 dias.

## Observação

| Item | Estado |
| --- | --- |
| Identidade | Estável durante a observação. `ready`, `migrationSourceEligible` e `sendPermitted` falsos. |
| Contêineres | `app` em execução desde 21/10 e `caddy` desde 13/10, ambos `unless-stopped`. O app monta o diretório de dados com escrita. |
| Escritor | Um processo Node do contêiner (UID 1000) mantém abertos banco, WAL e SHM. |
| Base | Banco com mtime de 21/10; WAL e SHM com mtime de 11/12 18:06Z. |
| Units legadas | `posta.service` ativa/exited (depende do Docker); `posta-backup.timer` aguardando; `posta-backup.service` inativo. |
| Units novas | Supervisor, coordenadores, receiver, worker, testemunha, egress, aplicação, diagnóstico e certificado SNS: todas `not-found`. |
| Gates de envio | Ambiente não lido por desenho. Backup externo não verificado nesta coleta. |
| Limites | Nenhum arquivo de origem, SQLite, ambiente, configuração Docker ou backup aberto; nenhum serviço alterado. |

## Consequências

- Confirma a correção de 18/12: nenhuma política do supervisor está em produção; a implantação será a primeira instalação da versão nova (política 11).
- A contenção do escritor legado e uma cópia consistente continuam como pré-requisitos da migração.
- **Higiene IAM (executada às 17:27 UTC com autorização de Pedro):** removidas da função `rhcursos-email-deployer` as oito políticas temporárias antigas sem expiração (`PostaHostCompact*97375e5e`, `PostaHostMetadata*716d356c`, `PostaSourceP0*44cacac7`, `PostaSourceP1*6b5e2e08`), que ainda permitiam `ssm:SendCommand` e `ssm:GetCommandInvocation`. Cópias guardadas no journal privado. Permanecem `rhcursos-email-deploy`, `rhcursos-sales-reactivation-extension`, `PostaCutoverReadMetadata` (somente leitura) e `PostaSummaryRead20261214` (expirada em 15/12).
- **Atenção para a próxima inspeção:** o modelo `host-metadata-runner.json` não inclui `ssm:GetCommandInvocation`; nesta execução a leitura da saída dependeu de uma das políticas antigas removidas. Acrescentar essa ação, restrita à região, ao modelo antes de reutilizá-lo.
