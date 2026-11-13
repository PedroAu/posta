# Correção da importação e teste técnico — 13/10/2026

> Evidência histórica da execução de 13/10/2026, preservada. A revisão documental de 19/10 não repetiu testes, deploy ou envio. Para importações posteriores e pendências, consulte o [estado consolidado](estado-do-projeto.md).

O proprietário solicitou revisar a campanha e enviar um teste exclusivamente para `pedro@rhcursos.com.br`, além de corrigir a importação de contatos.

## Diagnóstico e correção

Os logs anteriores não registravam tentativas de importação. O sintoma foi reproduzido no endereço público com o cabeçalho `Nome completo;E-mail;Tag`: zero contatos importados, mensagem “Nome ou email inválido” e apresentação verde. O arquivo original do proprietário não foi fornecido; a reprodução confirma uma causa compatível com o sintoma relatado.

O importador agora reconhece Nome completo, E-mail, Email Address, First Name/Last Name e aliases de tag. Aceita vírgula, ponto e vírgula e tabulação, sem confundir separadores dentro de campos entre aspas. Colunas ausentes/repetidas e arquivos vazios recebem erro específico. Linhas inválidas são identificadas pelo número real da linha e pelo campo. O painel mostra falhas em vermelho e informa quando nenhum contato novo foi importado.

Cada tentativa recebe uma referência correlacionada ao log. O log contém status e contagens, sem nomes, emails ou conteúdo do arquivo. Consentimento, exclusão de duplicados, limite de 15.000 linhas e supressões são preservados. Excel deve ser exportado como CSV UTF-8.

## Teste real restrito

`SEND_ENABLED=false` permanece vigente. A opção separada `TEST_SEND_ENABLED=true` habilita um teste SES apenas para o email configurado do proprietário, acessível somente pela conta proprietária. O servidor recusa outros destinatários, contatos cancelados, remetente diferente do configurado e pipeline SNS não confirmado. Um rascunho admite um teste real; repetição e cliques concorrentes não duplicam o envio. Resultado ambíguo exige verificação, sem repetição automática.

O teste recebe prefixo `[TESTE INTERNO]` no assunto e rodapé que o identifica como solicitado pelo proprietário. O endereço postal permanece editável, sem dado fictício. Campanhas para a base continuam exigindo endereço preenchido e habilitação própria. O teste mantém a campanha como rascunho, registra aceitação SES e recebe os eventos de entrega/devolução/reclamação na Caixa de teste.

## Validação

42 testes de backend passaram, incluindo aliases CSV, falhas por coluna, teste exclusivo do proprietário, concorrência e eventos SES/SNS. O build passou. Esses testes usam SES/SNS simulados; a evidência da execução real é registrada separadamente após o envio.

A atualização foi publicada com backup anterior, conferência SHA-256 e healthcheck 200. [Manifesto](evidence/import-test-release-manifest.json), [execução](evidence/import-test-deploy-result.json).

## Resultado real

Uma mensagem foi enviada para `pedro@rhcursos.com.br` em 13/10/2026 às 13:10:59, horário de Brasília. O SES aceitou o envio e o evento SNS assinado confirmou entrega ao servidor de destino às 13:11:01. O banco e a Caixa de teste mostram um único job `ses-test`, aceito e entregue, sem erro. Nenhum job de campanha real foi criado; o rascunho foi preservado.

[Comprovante técnico](evidence/teste-envio-real-20261013.json), [comprovante no painel](evidence/teste-email-entregue-20261013.png). Essa entrega não comprova leitura nem posição na caixa principal. O descadastro possui link individual no email; seu cancelamento real não foi executado neste teste.

Após o envio, o link público individual de descadastro retornou HTTP 200 e exigiu confirmação, sem executar cancelamento. O HTML enviado continha “Olá, Pedro” e o rodapé técnico. O backup privado após o teste concluiu com sucesso, mantendo `SEND_ENABLED=false`. [Verificação posterior e log de erro de importação](evidence/teste-post-send-check-20261013.json).

Na aplicação publicada, o cabeçalho antes inválido passou a reconhecer o contato existente como duplicado, sem duplicá-lo. Um email inválido recebeu erro por linha e referência de suporte; ambas as tentativas foram correlacionadas aos logs. [Cabeçalhos corrigidos](evidence/importacao-corrigida-20261013.png).

A tentativa de verificar seleção de arquivo pela automação do Chrome foi bloqueada porque a extensão não tem acesso a URLs de arquivo. Essa permissão não foi alterada. A validação no navegador usou o conteúdo CSV; a seleção manual de arquivo pelo proprietário não foi observada nesta execução.
