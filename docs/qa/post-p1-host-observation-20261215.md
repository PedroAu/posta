# Posta | Inspeção da instalação atual em 15/12/2026

**A versão anterior mantém a base aberta para escrita. Manter a instalação atual.** A inspeção autorizada localizou os processos que precisam de atenção na troca de versão. O resultado não autoriza interromper serviços ou usar a base observada como origem da migração.

## Evidência da EC2 em Ohio

Uma execução do [documento de metadados](post-p1-host-metadata-package-20261215.md) retornou sucesso às 17h24 de Brasília. O operador conferiu a conta, a função, a instância, os bytes, o identificador de versão, o hash e o histórico de uma única invocação. Os identificadores dos processos, contêineres e comandos ficam no registro privado. O coletor observou metadados sem abrir banco ou backup, ler valores de ambiente ou alterar serviços.

| Observação às 17h24 | Consequência para o deploy |
| --- | --- |
| O aplicativo e o Caddy estavam em execução no Docker com reinício automático salvo parada explícita. A unidade posta.service estava ativa com o iniciador já encerrado e dependia do Docker. | Uma unidade ativa com o iniciador encerrado não prova que o aplicativo parou. Evitar parar a composição inteira, pois a configuração histórica também derruba o proxy. |
| O aplicativo tinha o diretório de dados montado com permissão de escrita. Um processo Node mantinha abertos o banco, o WAL e o SHM. | Tratar os três como potencialmente ativos. Conter escritores antes de uma cópia consistente e conferir a identidade da fonte novamente no corte. |
| O timer de backup aguardava execução. O serviço de backup estava inativo na consulta. | Incluir o timer no plano da janela e aguardar o fim de eventual cópia iniciada. Nenhum agendamento foi alterado. |
| O supervisor, o coordenador de entrada e a aplicação novos não foram encontrados como unidades instaladas. | O ensaio de laboratório não representa a versão do servidor. A unidade candidata do remetente ficou fora da lista consultada. |
| As identidades conferidas no início e no fim da observação coincidiram. Entre 141 registros, três eram relevantes. Faltou informação de executável em 104 observações. Nenhum dos três registros relevantes foi omitido pelo limite de saída. | Visibilidade parcial. Não excluir outros escritores com base nessa consulta. Não há prova de bloqueio de transmissão, da revisão implantada ou de ausência de requisições em andamento. |

Os indicadores de origem elegível, backup verificado, prontidão e permissão de envio permaneceram falsos. O [ensaio de restauração de 14/12](posta-restauracao-isolada-20261214.md) cobre outra etapa. A [decisão do titular](story-1-1-2-v0-admin-protocol-20261215.md) prevê cópia privada criptografada fora do aplicativo, acesso limitado ao titular e à recuperação autorizada, revisão em 30 dias e nenhuma exclusão automática.

## Proteções verificadas fora da EC2

O [ensaio do Caddy](../../scripts/verify-cutover-intake-proxy.mjs) usou o binário 2.11.9 da imagem local de digest `sha256:78bd35025c7ba85961dd149ae670315129954e77abe2383ac47c89106b35ade9` numa rede isolada. O proxy encaminhou os pedidos públicos ao socket Unix. Com o receptor indisponível devolveu 503, sem redirecionar os pedidos à aplicação e sem registrar o marcador. O ensaio usa um receptor experimental e uma aplicação simulada. Não comprova persistência ou funcionamento do login real durante a troca.

O [procedimento de retirada](../../scripts/retire-legacy-app.py) agora recusa inconsistência entre estado e PID e mudanças do processo ou do início da execução observadas entre etapas. Cinco casos de [regressão](../../tests/retire_legacy_app_test.py) falharam antes do ajuste. A comparação local não elimina uma corrida entre a última leitura e o comando Docker nem vincula invocações diferentes. Se houver mudança após alterar a política de reinício, conferir o estado antes de qualquer nova decisão. A rotina não reinicia a aplicação automaticamente.

Antes de abrir [P2](../architecture/pacote-prova-origem-main-20261203.md#8-p2-contenção-necessária-para-fonte-elegível), demonstrar destino para login e recepção durável de descadastros e eventos, impedir envios antigos, identificar e drenar operações em andamento, controlar Docker, systemd e demais escritores, confirmar restauração e definir tratamento de falhas. A janela e seus impactos precisam de autorização própria. A inspeção não alterou o tráfego.

## Limpeza e retenção

O SSM recusou excluir a versão 1 isoladamente com `InvalidDocumentOperation`. O executor retirou a política temporária e confirmou sua ausência às 17h24min45s. O histórico do comando permanece no SSM. O registro privado contém a projeção dos campos permitidos e o hash da resposta. Revisão em 30 dias, sem exclusão automática.

Às 17h32 a limpeza do documento estava pendente. A permissão inicial foi encerrada. O [DeleteDocument por nome](https://docs.aws.amazon.com/systems-manager/latest/APIReference/API_DeleteDocument.html) abrange todas as versões. A alternativa submetida ao titular prevê concessão separada apenas para consultar e remover o documento identificado, por até cinco minutos. Conferir origem, conteúdo, hash SHA-256, versão única e histórico imediatamente antes da operação. Interromper em caso de divergência. A API por nome não protege contra substituição entre a conferência e a exclusão. A solução não executa novamente o documento na EC2.

### Encerramento em 15/12

Pedro autorizou a alternativa por nome. Às 17h40min48s foi concedido acesso restrito à consulta e exclusão do documento. Às 17h41min06s o executor confirmou proprietário, versão única, identificador, histórico, bytes e SHA-256. A exclusão pelo nome ocorreu sem forçar. Às 17h41min12s as consultas de descrição e conteúdo confirmaram a ausência do documento. Às 17h41min19s o executor confirmou a remoção da segunda concessão e a lista original de políticas da função. Isso encerra a pendência das 17h32. O comando não foi repetido na EC2. O histórico do SSM permanece e o registro privado será revisto em 30 dias, sem exclusão automática.
