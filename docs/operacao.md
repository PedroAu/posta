# Guia operacional da Posta

Revisão: 19/10/2026. Procedimento baseado no código e na [release publicada de 19/10](publicacao-fila-contatos-20261019.md); consulte o [estado documentado](estado-do-projeto.md) antes de operar. Responsável do piloto: proprietário da RH Cursos; manutenção técnica: operador autorizado. Não há aprovação por papéis implementada na interface.

## Preparar a sessão e os contatos

1. Entre no workspace próprio pelo endereço publicado e confira a empresa. Não use dados demonstrativos como base operacional.
2. Em Configurações, confira empresa, endereço físico, remetente e resposta. O endereço é obrigatório para campanha; a validação técnica rejeita um email isolado, mas não verifica a autenticidade de um endereço.
3. Cadastre somente contatos com origem e autorização registradas. Guarde a evidência fora do CSV conforme a [governança de dados](governanca-de-dados.md).
4. Para importar, exporte o Excel como CSV UTF-8. Use `nome,email,tag`; também são reconhecidos aliases como `Nome completo;E-mail;Tag`. Vírgula, ponto e vírgula e tabulação são aceitos. O limite do campo CSV na API é 1.500.000 caracteres, e a interface limita o arquivo a 1.500.000 bytes; há também limite JSON global de 2 MB. No máximo 15.000 registros por arquivo.
5. Confira importados, duplicados e erros por linha. HTTP 200 pode conter linhas rejeitadas ou zero inclusões. Guarde a referência `requestId`, contagens e data; não copie a base em logs de suporte.
6. Duplicados são ignorados, sem atualização de nome/tag. Cancelados e excluídos mantêm supressão após reimportação. A versão publicada permite editar nome/tag pelos detalhes e trocar tags em lote. Veja o fluxo abaixo.

Cada contato tem uma tag. Um segmento compara essa tag por igualdade; não representa uma combinação de interesses. Para histórico de cursos, preserve o mapa completo em armazenamento privado e trate a tag principal como classificação operacional. Consulte as [pendências da importação de 19/10](estado-do-projeto.md#importação-do-histórico-em-1910).

## Editar contatos e tags — publicado em 19/10

Abra os detalhes e use **Editar nome e tag**. Nome/tag podem ser corrigidos sem alterar email, origem, consentimento ou cancelamento. O formulário compara os valores anteriores; em conflito, use **Recarregar detalhes** e revise antes de salvar.

Para lote, filtre a base, marque contatos ou use **Selecionar filtrados (até 1.000)** e depois **Alterar tag dos selecionados**. Confira a quantidade; a seleção pode conter contatos fora do filtro visível. A tag substitui a anterior, e campo vazio remove. Se algum contato/tag mudou, todo o lote é recusado; **Atualizar lista** limpa a seleção para nova revisão. A operação não cria segmentos automaticamente.

Filas existentes mantêm o público e o HTML de quando foram criadas; alterações de nome/tag valem para filas futuras. Reimportar duplicados continua sem atualizar cadastro. As tags dos 305 duplicados reais foram aplicadas na [publicação de 19/10](publicacao-fila-contatos-20261019.md), com backup e verificação de preservação dos demais dados.

## Preparar e revisar a campanha

1. Crie um rascunho ou duplique uma campanha para criar uma nova versão. Informe nome, assunto, prévia, remetente, resposta e público.
2. A opção de público geral reúne inscritos com consentimento; um segmento restringe pela tag. Confira o número elegível na revisão e a origem de cada grupo.
3. Edite os blocos, valide links HTTP(S), imagens, texto alternativo e personalização `{{nome}}`. O servidor escapa texto e não aceita HTML livre como editor.
4. Salve uma prévia na Caixa de teste e confira conteúdo e rodapé. Essa ação cria um registro `preview`, sem envio externo.
5. Se simular, use uma cópia própria para simulação: ela é processada e deixa de ser editável como rascunho. A simulação exige os requisitos de campanha, incluindo endereço postal; só dispensa o provedor pronto. Não comprova entrega.

**Agendar agenda apenas uma simulação local.** O processo servidor precisa estar ligado; após uma parada, horários vencidos podem ser processados ao retornar. Jornadas de automação também só simulam etapas. Não há agendamento de campanha real nem execução real de jornadas nesta versão.

## Teste real ao proprietário

O teste externo é uma ação diferente da prévia local. Exige autorização específica de conteúdo/destinatário, SES pronto e `TEST_SEND_ENABLED=true`, acessível somente ao proprietário configurado. Não habilita campanhas da base.

O destinatário precisa ser o proprietário, cadastrado com consentimento, inscrito e sem supressão. Informe o nome exato do rascunho para confirmar. O teste dispensa o endereço postal exclusivamente para seu rodapé técnico; a campanha normal não dispensa esse requisito. Um rascunho aceita uma solicitação de teste; conflito ou resultado incerto exige consultar o registro, sem duplicar imediatamente para tentar novamente.

Registre `job.id`, identificador do provedor, aceitação e feedback. Após uso, o operador deve avaliar o encerramento da janela de teste e desabilitar a opção conforme a autorização. Não presumir que a opção está hoje habilitada pelo registro de 13/10.

## Autorizar e executar uma campanha real

Antes de habilitar, registre: responsável/aprovação, ID e nome da campanha, versão do conteúdo, assunto, remetente, público/tag, quantidade elegível, finalidade, horário e limite do envio autorizado. As contagens são dinâmicas: refaça a revisão imediatamente antes da execução.

O operador confere backup recente, fila preexistente e prontidão SES/SNS. `SEND_ENABLED` é global ao servidor; habilitá-lo pode permitir o processamento de jobs já enfileirados. Só altere a configuração após conferir essa fila e o escopo autorizado. A mudança exige recriar o container; editar o arquivo de ambiente não muda o processo ativo.

Na revisão, todos os requisitos devem passar: assunto, remetente/resposta, conteúdo, público autorizado, endereço postal, links e provedor/remetente. O envio pede o nome exato da campanha e retorna a quantidade enfileirada. A fila revalida supressão, status e consentimento antes de transmitir. A cota SES é compartilhada entre categorias; aprovação AWS não autoriza uma campanha.

Na versão publicada, abra os detalhes da campanha e use **Pausar fila**, **Retomar pendentes** ou **Cancelar campanha**. Retomada/cancelamento exigem o nome exato; cancelamento é definitivo para a fila. Uma transmissão já em processamento pode concluir. A retomada usa os mesmos jobs, sem recriar público ou repetir falhas. Confira contagens e resultados incertos antes de retomar.

Pausa e cancelamento são duráveis; filas reais ficam pausadas após reinício ou indisponibilidade e dependem de retomada manual. A opção global de envio permanece um controle administrativo, separado da pausa. Os controles estão publicados desde 19/10; em incidente que exija interromper o processo use [contenção](recuperacao-e-incidentes.md#interromper-envios).

## Acompanhar resultados

| Resultado | Interpretação e ação |
|---|---|
| `preview` / `simulated` | Processamento local, sem entrega externa |
| `queued` / `processing` | Pendente ou em processamento; não repetir a campanha |
| `accepted` | Provedor aceitou; aguardar feedback, sem presumir caixa de entrada |
| `delivered` | Servidor de destino recebeu; não prova leitura nem caixa principal |
| `bounced` / `complained` | Devolução/reclamação; conferir feedback e supressão. Bounce permanente e complaint suprimem automaticamente |
| `suppressed` | Contato bloqueado/inelegível, sem envio desse job |
| `cancelled` | Pendente cancelado sem transmissão; histórico anterior preservado |
| Campanha `paused` | Pendentes preservados, aguardando retomada explícita |
| `failed` | Pode incluir resultado incerto. Correlacionar com provedor antes de qualquer reenvio |
| Campanha `sent` | Fila terminou sem falha registrada; não significa entrega de todas as mensagens |

O painel agrega feedback separadamente de aceitação. A Caixa de teste lista até 500 registros; não é extrato integral. A exportação de contatos contém os contatos filtrados (`nome,email,tag,status`); não inclui toda a prova de consentimento. A exportação de relatórios usa processamento real/local; aberturas e cliques demonstrativos não são métricas reais.

## Validar descadastro e encerrar

Use um destinatário e mensagem autorizados para esse teste. Abrir o link individual só mostra confirmação; confirmar o formulário ou receber one-click válido efetiva a supressão. Confira status cancelado, exclusão de campanhas futuras e supressão após reimportação. Não faça essa validação em contatos de clientes por conveniência. Se o próprio proprietário for cancelado, novos testes ficam bloqueados; não remova a supressão para contornar o controle.

Ao concluir, registre quantidades por estado, feedback recebido, problemas, decisão sobre resultados incertos, backup e responsável. Não declarar sucesso integral com base em healthcheck, aceitação ou ausência de erro. Sem alertas automáticos implementados, faça conferência manual antes/depois das campanhas e verifique diariamente o backup durante uso ativo; essa é a rotina proposta, não uma rotina já comprovada.
