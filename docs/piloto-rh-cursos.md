# Piloto Posta — RH Cursos

> Referência do piloto, revisada documentalmente em 19/10/2026. As observações de publicação/teste abaixo são de 13/10. A base recebeu uma importação histórica em 19/10; veja o [estado consolidado](estado-do-projeto.md). Procedimento detalhado: [operação](operacao.md).

Decisão confirmada em 13/10/2026: iniciar pela própria RH Cursos. O primeiro piloto valida operação de email marketing com um único proprietário; validação comercial com outras empresas fica para uma etapa posterior.

## Configuração

- Empresa: RH Cursos.
- Responsável e remetente: Pedro, `pedro@rhcursos.com.br`.
- Provedor: Amazon SES, `us-east-2`.
- Endereço: `https://posta.rhcursos.com.br`, com Cloudflare e login da Posta. Publicação DNS autorizada expressamente e concluída em 13/10/2026.
- Envio: campanhas para a base desabilitadas (`SEND_ENABLED=false`). Um teste técnico separado foi autorizado pelo proprietário e entregue exclusivamente para `pedro@rhcursos.com.br`. Aprovação de implantação e de DNS não autoriza disparar campanhas.
- Capacidade pretendida: até 15 mil no total entre categorias; frequência de campanha ainda precisa ser definida. Começar por um teste pequeno.
- Frequência: proprietário informou que ainda não sabe; o pedido SES foi apresentado e aprovado como piloto sem calendário fixado.
- Origem declarada: formulário do site e inscrição no curso. Preservar autorização antes da importação; o formulário e a base não foram auditados.
- Pedidos e respostas: caixa de email habitual, conforme escolha do proprietário.
- Login no endereço público: conferido no navegador, com proprietário Pedro e workspace RH Cursos.

## Sequência de operação

| Etapa | Resultado para avançar | Evidência |
|---|---|---|
| Acesso | HTTPS público válido, login do proprietário, cadastro/demo públicos fechados | Registro HTTP e conferência no navegador |
| Eventos | Assinatura SNS confirmada; mensagens sem assinatura rejeitadas | Diagnóstico SES/SNS e teste HTTP seguro |
| Configuração da empresa | Endereço postal real e remetente/resposta conferidos | Configurações salvas pelo proprietário |
| Primeiro teste | Destinatário e conteúdo aprovados, SES de produção liberado conforme requisito atual da Posta | Aprovação registrada antes de habilitar envio |
| Entrega | Aceitação do provedor, evento de entrega, conferência na caixa e descadastro funcional | IDs correlacionados e resultado observado; aceitação não equivale a entrega |
| Campanha pequena | Curso, links e público autorizado definidos; quantidade aprovada | Revisão da campanha antes de enviar |
| Avaliação | Uso recorrente, fila e custos acompanhados, problemas resolvidos | Registro de cada campanha e resumo do piloto |

O pedido SES foi autorizado, submetido e aprovado, com os canais informados e a frequência ainda em definição. Revisão AWS **GRANTED**, produção habilitada, cota de 50.000 destinatários/24h e taxa máxima de 14 por segundo. O ritmo conservador do worker não foi alterado. A Posta mantém `SEND_ENABLED=false`; o teste técnico usa uma opção separada, limitada ao email configurado do proprietário. Campanhas exigem endereço físico e autorização própria.

## Primeiro teste técnico concluído

Campanha **Piloto RH Cursos — teste técnico** salva no workspace publicado, com assunto **RH Cursos — teste do piloto Posta**, três blocos de conteúdo e público restrito à tag **Piloto interno**. O segmento **Piloto interno — RH Cursos** contém somente o contato autorizado de Pedro. A campanha permanece em rascunho.

Uma prévia personalizada foi salva na **Caixa de teste**, com destinatário fictício `previa@teste.local`, modo local. Após autorização expressa, um único teste real foi enviado para `pedro@rhcursos.com.br`, com prefixo `[TESTE INTERNO]` e rodapé que explica a finalidade técnica. O SES aceitou e o evento SNS confirmou entrega ao servidor de destino às 13:11:01 de 13/10/2026, horário de Brasília. [Comprovante](evidence/teste-envio-real-20261013.json). A leitura, a posição na caixa principal e o cancelamento real ainda não foram verificados.

O teste recebeu link individual de descadastro. Antes de usar a base, preencher o endereço postal, validar o descadastro e revisar público e conteúdo com autorização própria. Nenhuma base de clientes foi importada neste teste.

## Acompanhar durante o piloto

- Tempo para criar/revisar uma campanha e agendar uma simulação local; não há agendamento de envio real.
- Público elegível e excluído por ausência de consentimento ou supressão.
- Aceitos, entregues, devolvidos, reclamados, falhos e estados incertos.
- Tempo e continuidade da fila; nenhuma repetição automática de envio incerto.
- Resultado do descadastro e preservação da supressão após reimportação.
- Disponibilidade do painel, execução de backup, capacidade de restauração e uso de disco.
- Custos reais AWS e tempo gasto na operação.

Critério de encerramento proposto: completar um teste ponta a ponta e duas campanhas pequenas aprovadas, com resultados e problemas registrados. Avaliar ampliação da base depois disso. Até 15 mil contatos é capacidade de importação já testada com dados fictícios; não comprova envio real de 15 mil.

## Informações do proprietário ainda necessárias

1. Endereço postal da RH Cursos para o rodapé.
2. Preservar evidências de autorização do público efetivo. A importação de 19/10 registra declaração expressa de consentimento, sem autorizar disparo; tags de 305 duplicados permaneciam pendentes no registro.
3. Curso ou conteúdo escolhido e grupo de destinatários para a primeira campanha real, depois do teste técnico.

## Ajustes aplicados e conferidos

O status de envio pendente no painel deixou de chamar o ambiente publicado de “local”. O campo de endereço postal agora orienta preencher endereço físico; configurações rejeitam um email isolado nesse campo e a revisão também bloqueia valores antigos desse tipo. A pedido do proprietário, as informações permanecem editáveis em Configurações. O endereço físico será preenchido posteriormente; o valor de email indevido foi removido desse campo. Campanhas para a base requerem endereço físico antes de serem habilitadas.

35 testes de backend e build passaram. Release atualizado na EC2 com backup prévio, envio mantido desabilitado, banco e assinatura SNS preservados; container saudável e interface publicada conferida. [Manifesto](evidence/pilot-release-manifest.json), [resultado da atualização](evidence/pilot-update-result.json).

Na atualização seguinte, a importação foi corrigida para cabeçalhos comuns, mensagens por campo e resultado visual coerente. Foram adicionados logs de contagens sem dados dos contatos e um teste SES exclusivo do proprietário. 42 testes de backend e build passaram; publicação e entrega do teste foram conferidas. [Registro atual](importacao-e-teste-20261013.md).

Nenhuma compra adicional, envio de campanha ou atendimento de terceiros é autorizado por este documento.
