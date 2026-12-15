# Posta | Restauração isolada de 14/12/2026

**A cópia de 03h04 de Brasília foi restaurada e passou nas verificações do SQLite na EC2 do Posta.** A [evidência sanitizada](posta-restauracao-isolada-20261214.json) registra uma única execução SSM entre 19h21min33s e 19h21min35s, com status Success, código 0 e stderr vazio. O banco em uso não foi aberto nem substituído. Nenhum serviço foi interrompido.

## O que foi comprovado

| Verificação | Resultado |
| --- | --- |
| Arquivo selecionado | 2.633.728 bytes. A versão retornada no cabeçalho e no download coincidiu com a [seleção anterior](post-p1-backup-head-20261214.md). |
| Integridade dos bytes | CRC64NVME calculado sobre o objeto inteiro coincide com a referência do S3. A cópia isolada tem tamanho e SHA-256 iguais aos dos bytes baixados. |
| Reabertura | A cópia passou por restauração em memória com a API de backup do SQLite. `integrity_check` retornou `ok` e `foreign_key_check` não encontrou violações. |
| Estrutura | O resumo dos 27 objetos do catálogo da cópia confere com o [catálogo V0](source-p1-catalog-local-match-20261204.md). |
| Limpeza | A pasta temporária em memória foi removida antes do resultado positivo. O documento SSM foi removido e sua ausência confirmada às 19h21min56s. A permissão SSM temporária foi removida e a lista original de políticas foi confirmada às 19h22min05s. |

## Escopo e execução

Pedro autorizou a restauração isolada no servidor e a alternativa condicional apenas se houvesse recusa da versão explícita. A consulta da identidade IAM do perfil da instância por GetInstanceProfile não foi permitida. A execução usou o acesso disponível no servidor. Não se concedeu acesso adicional ao S3 nem se modificou o perfil da instância.

O primeiro HEAD com versão explícita recebeu 403. Conforme a exceção autorizada à [seção 7 do plano](../architecture/pacote-prova-origem-main-20261203.md#7-backup-e-restauração-isolada), o verificador exigiu que a versão atual, o tamanho, a criptografia e o checksum coincidissem com os valores privados fixados. Então fez uma única leitura condicional com If-Match no ETag. A versão retornada, o ETag e os demais campos foram conferidos novamente antes de abrir a cópia isolada. Essa prova vale para a versão examinada enquanto atual. Não demonstra permissão para recuperar versões históricas.

O [verificador](../../scripts/isolated_backup_restore.py) usou as rotinas de [cópia e inspeção](../../scripts/verify-isolated-s3-sqlite.py) em diretório privado e descartável no tmpfs do servidor. Os testes locais usaram dados sintéticos. Os [14 cenários](../../tests/isolated_backup_restore_test.py) e o ensaio do comando em Linux sem rede passaram. O teste negativo de troca de versão rejeita a cópia antes de abrir o SQLite.

O documento sem parâmetros recebeu nome derivado do SHA-256. A identidade AWS, a instância, o agente SSM e a quota foram verificados antes da criação. O acréscimo de 396 caracteres às políticas inline totalizou 10.119 de 10.240 na estimativa compacta. A permissão foi limitada ao novo documento e à instância, com prazo até 19h45. A lista de comandos exigiu duas páginas. A primeira verificação parou antes da invocação por haver paginação. A leitura completa encontrou zero comandos antes do único envio ao SSM e um ao final. O documento publicado foi comparado com a versão 1 e os bytes fixados, inclusive antes da remoção.

Os identificadores privados da versão e o conteúdo bruto da operação ficam fora do repositório. Os hashes do documento e da solicitação estão no relatório JSON. Os metadados da execução permanecem sujeitos à retenção do serviço. O documento de resumo IAM aplicado anteriormente permanece com expiração de sua concessão à meia-noite.

## Limites

Não houve comparação de dados com a base viva, recuperação de alterações posteriores às 03h04, migração V0, troca de banco, inicialização da aplicação nessa cópia, implantação nem envio de e-mail. Para o corte ainda é preciso conter escritores e processos de envio, confirmar uma fonte atual e recuperável e validar migração e recuperação na versão escolhida. A operação acima não substitui esse procedimento.
