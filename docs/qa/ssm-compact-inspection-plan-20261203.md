# Inspeção SSM compacta — novo pacote, ainda não aprovado

**Somente preparação local.** A [execução anterior](ssm-inspection-execution-20261203.md) permanece terminal e inconclusiva. Não se executou novo SendCommand, não se alterou o documento publicado e não se removeram políticas/recursos. Os candidatos compactos de hashes `252dd638…` e `2217c0ef…` foram substituídos localmente após revisões independentes; nenhum foi publicado. Esta proposta tem novo nome/hash e exige nova aprovação.

## Diagnóstico reproduzido localmente

O coletor original lista todos os processos observáveis, inclusive sem vínculo com Posta. O pacote anterior incluía dois relatórios integrais, um por candidato de banco, duplicando listas de processos, unidades e containers. A saída remota não preservou as seções completas, portanto **não é possível afirmar a composição real do excesso no host**. A causa estrutural é reproduzível com fixture, sem comando adicional no host:

| Processos sintéticos por candidato | JSON original | Projeção compacta | Limite de saída |
|---|---:|---:|---:|
| 64 | 30.616 bytes | 9.615 bytes | 20.000 bytes |
| 500 | 152.666 bytes | 9.646 bytes | 20.000 bytes |
| 4.096 | 1.165.780 bytes | 9.677 bytes | 20.000 bytes |

No caso sintético de 64 processos, cada seção de processos ocupa 9.030 bytes: juntas 18.060 bytes do total de 30.616. A fixture inclui as 19 unidades fixas do coletor, incluindo `posta-intake-coordinator.service` e as três unidades witness do RoleProfileV2, e os três materiais públicos selecionados (`selection.json`, `rebuild-evidence.json`, `migration-plan.json`). Os campos declarados sintéticos exercitam hashes, identidade e gênese, sem afirmar valores do host. Há um processo Node com descritor correspondente ao banco e demais processos não relacionados. São medidas da fixture, não contagem/tamanho inferidos do servidor. Os resultados completos estão no [JSON de medições e hashes](ssm-compact-inspection-plan-20261203.json).

## Mudança da saída, preservando informações decisivas

O [projetor puro](../../infra/aws/candidates/inspection/host-metadata-compact.py) recebe o resultado do mesmo coletor aprovado em RAM. Não abre arquivo, banco, processo, rede ou credencial adicional. As duas fontes originais (`posta_host_inventory.py` e `posta_supervisor_clock.py`) permanecem byte a byte iguais. O complemento do coletor foi alterado para incluir `posta-intake-coordinator.service`, `posta-witness-observe.service`, `posta-witness-egress-main.service` e `posta-witness-egress-dlq.service` na lista fixa e na atribuição de PIDs por unidade. A fixture confere a inclusão de `RoleProfileV2.UNITS`. A projeção usa protocolo `POSTA_HOST_METADATA_COMPACT_V2` e nunca altera `ready:false`.

| Seção | Preservado | Limite explícito |
|---|---|---|
| Seleção pública | Digest/inode, protocolo, IDs e gê­nese declarada, schemaHash/indexCatalogHash/plan | 4.200 bytes; excesso afeta só esta seção e informa erro |
| Unidades | Todas as units fixas, status, installed, PID, unitFile e indicador de cgroup | Uma tabela com nomes de colunas, 3.200 bytes; não repetir por banco |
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

Documento candidato [JSON](../../infra/aws/candidates/inspection/ssm-host-metadata-compact-document.json), 16.922 bytes, SHA-256:

`97375e5ed276b1b891adfad07e2ca45549b4c523cf1acdb9e0bda27177cc3514`.

Nome fixo: `PostaHostMetadataCompact-97375e5ed276b1b891adfad07e2ca45549b4c523cf1acdb9e0bda27177cc3514`. Não usa o nome anterior nem UpdateDocument. Versão1, Command, Linux, sem parâmetros, um passo `inspectMetadata`, prazo240s. O novo bundle contém as três fontes anteriores e o projetor puro, todos verificados por hash antes do uso em RAM.

Arquivos para revisão:

- [CreateDocument](../../infra/aws/candidates/inspection/ssm-host-metadata-compact-create.json).
- [Request de execução ainda sem hash AWS](../../infra/aws/candidates/inspection/ssm-host-metadata-compact-request.template.json). O hash AWS só poderá substituir o placeholder após publicação e Get/Describe/Content exatamente conferidos, como no procedimento anterior.
- [Policy publisher](../../infra/aws/candidates/access/posta-host-inspection-compact-publisher-policy.json), nome inline proposto `PostaHostCompactPublisher97375e5e`, e [Put correspondente](../../infra/aws/candidates/inspection/ssm-host-metadata-compact-put-publisher.json).
- [Policy runner](../../infra/aws/candidates/access/posta-host-inspection-compact-runner-policy.json), nome inline proposto `PostaHostCompactRunner97375e5e`, e [Put correspondente](../../infra/aws/candidates/inspection/ssm-host-metadata-compact-put-runner.json).

Os escopos permanecem documento exato+instância `i-088289af2e249c75e`, perfil `rhcursos-email-deployer`, Ohio. A concessão de leitura de resultado continua regional e os riscos administrativos já descritos no [pacote de aprovação anterior](ssm-inspection-approval-package-20261203.md) permanecem. As políticas anteriores não autorizam o novo ARN; nenhuma delas foi ampliada. Publicação, duas concessões exatas e execução única precisam de autorização deste novo pacote. Resposta perdida não permite reenvio; não há cleanup implícito.

## Validação local

Sete contraprovas PASS: excesso de processos não relacionados preservando seleção/units/clock/backup; excesso de correspondências com contadores de omissão; overflow isolado sem descartar outras seções; visibilidade parcial/troca entre varreduras; campos extras de processo excluídos da saída. JSON/AST e hashes do bundle/documento/requests foram verificados, preservando as duas fontes originais. A fixture cobre os três materiais públicos e as 19 unidades fixas, incluindo `RoleProfileV2.UNITS`, com saídas compactas de 9.615, 9.646 e 9.677 bytes para 64, 500 e 4.096 processos por candidato. O complemento anterior foi corrigido; o documento anterior permanece separado e não foi alterado. Nenhuma chamada AWS nem teste em host remoto ocorreu nesta preparação. Os testes27+5 dos módulos originais são os do pacote anterior; não comprovam a nova projeção no host.
