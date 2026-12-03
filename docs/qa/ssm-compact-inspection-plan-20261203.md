# Inspeção SSM compacta — novo pacote, ainda não aprovado

**Somente preparação local.** A [execução anterior](ssm-inspection-execution-20261203.md) permanece terminal e inconclusiva. Não se executou novo SendCommand, não se alterou o documento publicado e não se removeram políticas/recursos. Esta proposta tem novo nome/hash e exige nova aprovação.

## Diagnóstico reproduzido localmente

O coletor original lista todos os processos observáveis, inclusive sem vínculo com Posta. O pacote anterior incluía dois relatórios integrais, um por candidato de banco, duplicando listas de processos, unidades e containers. A saída remota não preservou as seções completas, portanto **não é possível afirmar a composição real do excesso no host**. A causa estrutural é reproduzível com fixture, sem comando adicional no host:

| Processos sintéticos por candidato | JSON original | Projeção compacta | Limite de saída |
|---|---:|---:|---:|
| 64 | 20.288 bytes | 3.878 bytes | 20.000 bytes |
| 500 | 142.302 bytes | 3.891 bytes | 20.000 bytes |
| 4.096 | 1.155.380 bytes | 3.904 bytes | 20.000 bytes |

No caso sintético de64 processos, cada seção de processos ocupa9.030bytes: juntas18.060bytes do total20.288. Unidades169, containers112 e arquivos183bytes por candidato. O fixture usa um processo Node com descritor correspondente ao banco e demais processos não relacionados. São medidas da fixture, não contagem/tamanho inferidos do servidor. Os resultados completos estão no [JSON de medições e hashes](ssm-compact-inspection-plan-20261203.json).

## Mudança da saída, preservando informações decisivas

O [projetor puro](../../infra/aws/candidates/inspection/host-metadata-compact.py) recebe o resultado do mesmo coletor aprovado em RAM. Não abre arquivo, banco, processo, rede ou credencial adicional. As fontes originais e o complemento anterior permanecem byte a byte iguais. A projeção usa protocolo `POSTA_HOST_METADATA_COMPACT_V2` e nunca altera `ready:false`.

| Seção | Preservado | Limite explícito |
|---|---|---|
| Seleção pública | Digest/inode, protocolo, IDs e gê­nese declarada, schemaHash/indexCatalogHash/plan | 3.200bytes; excesso afeta só esta seção e informa erro |
| Unidades | Todas as units fixas, status, installed, PID, unitFile e indicador de cgroup | Uma tabela com nomes de colunas, 3.200bytes; não repetir por banco |
| Banco/WAL/SHM | Ambos paths candidatos, stat, mount, boot e todos os motivos de desconhecimento | 2.500bytes; nenhum SQLite aberto |
| Processos | Primeiro correspondências de descritores do banco/WAL/SHM, depois PIDs de units/containers, depois classes relevantes | Até12 linhas por candidato, 2.800bytes por seção; PID/start/UID/GID/PPID/classe/netns e contagem de FDs por recurso |
| Containers | ID saneado, PID e restart policy | Até8 linhas, total observado e omitidos explícitos; 1.300bytes |
| Relógio | Amostra kernel e motivos de falha originais | 700bytes |
| Backup | Última execução observada/resultado/tempos originais | 600bytes; não prova restauração |
| Entradas | Portas80/443/4311 e motivos de visibilidade limitada | 250bytes |

As listas de processos incluem contagem observada total, relevante, não relacionada não listada, omitidos relevantes e omitidos com descritores correspondentes ao banco. Preservam `partial_proc_visibility`, número/tipo de observações indisponíveis e sempre `completeHostInventory:false`. Omissão nunca é convertida em zero processos ou exclusão comprovada. Os números individuais de FD são agregados por database/WAL/SHM; a inspeção não é prova de fence ou rastreio completo de descritores.

Se as duas varreduras divergirem em units, containers, backup, portas ou boot, `sharedMetadataChangedBetweenScans` informa quais seções mudaram; a projeção comum da primeira observação não é apresentada como estado atual estável. Os dados por candidato permanecem separados. Head/schema vivo, autoridade atual e restauração continuam desconhecidos.

O limite por seção retorna `section_output_budget`, tamanho observado e `complete:false`, preservando as demais seções. `overflowSections` identifica qualquer perda. Não há fallback que faça uma seção excedente desaparecer silenciosamente. O tamanho original e de processos/units/containers/files por candidato também é informado para diagnosticar uma futura execução, sem imprimir payload excedente. Uma violação excepcional do teto global produz falha do script, nunca exit0 de erro de orçamento tratado como relatório completo.

## Novo documento e aprovação necessária

Documento candidato [JSON](../../infra/aws/candidates/inspection/ssm-host-metadata-compact-document.json), 16.774bytes, SHA-256:

`252dd6381dab7da495bd184a413237df36e9df56bd885e9f03cdededd099a7bc`.

Nome fixo: `PostaHostMetadataCompact-252dd6381dab7da495bd184a413237df36e9df56bd885e9f03cdededd099a7bc`. Não usa o nome anterior nem UpdateDocument. Versão1, Command, Linux, sem parâmetros, um passo `inspectMetadata`, prazo240s. O novo bundle contém as três fontes anteriores e o projetor puro, todos verificados por hash antes do uso em RAM.

Arquivos para revisão:

- [CreateDocument](../../infra/aws/candidates/inspection/ssm-host-metadata-compact-create.json).
- [Request de execução ainda sem hash AWS](../../infra/aws/candidates/inspection/ssm-host-metadata-compact-request.template.json). O hash AWS só poderá substituir o placeholder após publicação e Get/Describe/Content exatamente conferidos, como no procedimento anterior.
- [Policy publisher](../../infra/aws/candidates/access/posta-host-inspection-compact-publisher-policy.json), nome inline proposto `PostaHostCompactPublisher252dd638`, e [Put correspondente](../../infra/aws/candidates/inspection/ssm-host-metadata-compact-put-publisher.json).
- [Policy runner](../../infra/aws/candidates/access/posta-host-inspection-compact-runner-policy.json), nome inline proposto `PostaHostCompactRunner252dd638`, e [Put correspondente](../../infra/aws/candidates/inspection/ssm-host-metadata-compact-put-runner.json).

Os escopos permanecem documento exato+instância `i-088289af2e249c75e`, perfil `rhcursos-email-deployer`, Ohio. A concessão de leitura de resultado continua regional e os riscos administrativos já descritos no [pacote de aprovação anterior](ssm-inspection-approval-package-20261203.md) permanecem. As políticas anteriores não autorizam o novo ARN; nenhuma delas foi ampliada. Publicação, duas concessões exatas e execução única precisam de autorização deste novo pacote. Resposta perdida não permite reenvio; não há cleanup implícito.

## Validação local

Cinco contraprovas PASS: excesso de processos não relacionados preservando seleção/units/clock/backup; excesso de correspondências com contadores de omissão; overflow isolado sem descartar outras seções; visibilidade parcial/troca entre varreduras; campos extras de processo excluídos da saída. JSON/AST e hashes do bundle/documento/requests foram verificados, preservando as fontes publicadas anteriores. Nenhuma chamada AWS nem teste em host remoto ocorreu nesta preparação. Os testes27+5 dos módulos originais são os do pacote anterior; não comprovam a nova projeção no host.
