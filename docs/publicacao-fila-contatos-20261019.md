# Publicação de fila e contatos — 19/10/2026

## Resultado em produção

Publicação concluída às **22:08 de 19/10/2026**, horário de São Paulo, em [posta.rhcursos.com.br](https://posta.rhcursos.com.br). Release `posta-queue-contacts-20261019-4aa26901`, imagem `sha256:799cbada9a3262cec34232c58825fe4953570846380f77bc460518c61930db3b`.

- Controles de pausa, retomada e cancelamento da fila publicados.
- Edição individual de nome/tag e tags em lote publicadas.
- **305 tags alteradas**, 1.378 já classificadas; os 1.683 contatos do manifesto histórico estão com a tag esperada, sem pendências.
- **2.445 contatos** contados no workspace antes e depois; nenhum contato criado ou removido nessa operação.
- **`SEND_ENABLED=false` e `TEST_SEND_ENABLED=false`** conferidos no container em execução. Nenhuma campanha ou teste externo foi enviado nesta publicação.
- Campos de contatos fora da tag, supressões, jobs e entidades comparados com o backup anterior e preservados.

## Escopo e procedimento

O proprietário autorizou publicar os controles de fila e a edição de contatos/tags, aplicar as classificações dos 305 contatos pendentes e manter ambos os controles de envio desabilitados. A sessão da conta administrativa existente foi usada; nenhuma política IAM foi aplicada ou permissão ampliada.

O preflight encontrou a aplicação saudável, 2.445 contatos, banco íntegro, nenhum job em processamento e nenhuma campanha agendada. `SEND_ENABLED` estava false, mas `TEST_SEND_ENABLED` ainda estava true; ambos foram fixados em false e o container foi recriado antes do build.

O pacote foi conferido contra os hashes dos 28 fontes, com backup consistente antes das mudanças. A imagem foi construída na EC2 e passou em smoke sintético sem rede, cobrindo pausa/retomada/cancelamento, edição de contato e lote de tags. O atualizador administrativo também havia sido exercitado com dados sintéticos, inclusive repetição e reversão integral em conflito.

Na primeira execução, o container administrativo sem capabilities usou UID 0 e não conseguiu abrir o SQLite privado do UID 1000. A operação parou antes de alterar tags. A aplicação foi restabelecida com a imagem já testada e ambos os controles desabilitados. A transação foi então executada com o UID/GID proprietário do banco, diretório de auditoria privado, sem rede, filesystem raiz somente leitura e sem capabilities. As permissões do banco e do diretório de dados não foram relaxadas.

A aplicação ficou parada durante a transação; houve backup antes, auditoria de cada alteração e validação depois. O container voltou saudável com a nova imagem e ambos os controles de envio false.

## Verificação final

- SQLite atual e cópia anterior com `integrity_check=ok`; comparação de dados confirmou somente as 305 mudanças de tag previstas.
- Todas as tags do manifesto verificadas e 28 hashes de fonte conferidos no host.
- HTTPS: página e `/api/health` responderam 200; sessão anônima sem usuário, demo/cadastro indisponíveis; `/api/state` respondeu 401 sem autenticação. Os assets publicados correspondem ao build novo.
- Backup posterior `backups/posta-20261020T010736Z.sqlite` íntegro, com as tags atuais. Tamanho e ETag do objeto privado S3 conferidos contra a cópia local; timer de backup ativo. Isso não constitui novo ensaio de recuperação integral do serviço.
- Jobs preservados: uma prévia local e um teste SES aceito anteriormente. Nenhum job novo, nenhum job em processamento.

[Resultado consolidado](evidence/publicacao-fila-contatos-20261019-resultado.json), [verificação no host](evidence/publicacao-fila-contatos-20261019-verificacao.json), [HTTPS](evidence/publicacao-fila-contatos-20261019-https.json), [transação de tags](evidence/publicacao-fila-contatos-20261019-tags.json), [preflight](evidence/publicacao-fila-contatos-20261019-preflight.json), [primeira execução interrompida](evidence/publicacao-fila-contatos-20261019-deploy-inicial.json) e [reinício](evidence/publicacao-fila-contatos-20261019-reinicio.json). Auditoria por contato e banco anterior permanecem privados no host em `/opt/posta/operations/posta-queue-contacts-20261019-4aa26901/`.

## Limites e recuperação

A publicação não autoriza disparos. Não houve nova avaliação de prontidão SES/SNS, revisão jurídica ou resolução dos demais achados de segurança. O build registrou cinco alertas altos na árvore de desenvolvimento já documentados; após remover dependências de desenvolvimento, o audit dessa árvore retornou zero vulnerabilidades conhecidas.

Não voltar ao worker anterior com pendentes pausados/cancelados sem contenção e reconciliação: ele não observa a pausa da campanha. Consulte [recuperação e incidentes](recuperacao-e-incidentes.md). A imagem anterior e o pacote de fontes anterior foram preservados no host para recuperação controlada.

A [política temporária preparada](../infra/iam/posta-publicacao-20261019-temporaria.json) ficou somente como rascunho e não foi aplicada. O payload de tags está no prefixo privado `backups/`, sujeito à retenção existente. [Implementação e testes locais](implementacao-fila-contatos-20261019.md) e [estado consolidado](estado-do-projeto.md).
