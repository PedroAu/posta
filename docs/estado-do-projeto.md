# Estado consolidado da Posta

> **Estado em 03/12/2026:** o commit local `fe07309` reúne avanços de autenticação supervisionada, controles de fila, agendamento, ingressos e recuperação, com as limitações detalhadas nas Stories [1.1](stories/1.1.story.md), [1.2](stories/1.2.story.md) e [0.2](stories/0.2.story.md). Após os recortes locais posteriores ao commit, os gates convergidos passaram: Node 22 com 2.111 testes aprovados, 89 ignorados e zero falhas; lint, typecheck e build aprovados. A suíte Python anterior executou 751 testes, com 82 ignorados e sem falhas. No benchmark HTTP da publicação0018, 129 destinatários levaram 221,289 s no controle e 219,676 s com provas; a maior pausa piorou de 23,889 s para 25,091 s e as falhas HTTP continuaram: AC9 não atendido. O [inventário AWS após a política de leitura aprovada](qa/aws-read-policy-application-20261203.md) confirmou a instância ativa, SSM online, domínio SES verificado e duas assinaturas SNS confirmadas; não comprovou o runtime e continua `production_ready:false`. A testemunha independente, a reconciliação da barreira, o plano de migração operacional, implantação e provas de envio continuam pendentes. **Produção e envio seguem fechados.** Consulte o [quadro atual de implantação](implantacao-posta-producao.md) antes de operar. Os registros abaixo são históricos e não substituem essa verificação.

> **Sprint crítico ativo — 02/12/2026:** Prioridade às Stories 1.1 e 0.2, especialistas em paralelo e envio fechado. O [incremento atual](qa/dispatch-runtime-integrity-20261202.md) fixou o runtime do dispatcher por hash/FD, âncora V2 e trust store; ampliou o manifesto do supervisor. Testes Linux de integridade e despacho/recuperação com mTLS passaram, assim como lint/typecheck/testes/build. O instalador preserva o alias Python. A composição completa sob systemd ainda está em integração; produção depende da prova integrada e das validações de autoridade, ingressos/SQS, contenção e recuperação AWS. Este incremento não alterou recursos AWS.

> **Implantação em andamento:** o [quadro de implantação](implantacao-posta-producao.md) reúne etapas, responsáveis por função, gates e evidências. A fila direta de eventos foi criada em 11/11; ela ainda não tem consumidor operacional e não protege descadastros. Produção e envio continuam fechados.

> **Atualização de 09/11/2026 — produção não liberada.** A [Story 1.1](stories/1.1.story.md) continua em andamento. O código local atual recusa inicialização em produção; ele não é a release documentada em outubro. Não há prova de contenção contínua do escritor antigo, autoridade de frescor operacional, entrada durável de descadastros e eventos ou recuperação e saída de manutenção. Não habilitar envio ou recuperação concorrente com base nos registros históricos abaixo.
>
> No ensaio AWS sintético mais recente, foi identificada e corrigida localmente uma consulta de atributo inválido da fila; o observador corrigido leu o mesmo marcador da fila cifrada e verificou sua assinatura SNS. A stack foi removida e a chave de teste está agendada para exclusão. Consulte o [registro do ensaio](qa/sns-dlq-kms-drill-runbook.md), o [plano de corte candidato](qa/story-1.1-host-cutover-candidate-20261109.md) e a [reprodução da lacuna de autoridade](qa/freshness-authority-table-candidate-20261108.md). Verificações locais e o ensaio isolado não demonstram implantação ou funcionamento em produção. Em 09/11, a identidade STS do perfil de implantação respondeu para a conta RH Cursos; isso não comprova permissões para executar o plano nem o estado atual do servidor.
>
> **Regressão local de 10/11:** após as alterações candidatas de reserva e inventário, a suíte Node completa em Node 22.23.3 terminou com código 0 (o reporter de pontos não informou contagem); 44 testes Python passaram e o build terminou com código 0. Os SHA-256 observados foram `3dff8e9145ab264333d01bb7492fba5b7d799b3cc2fb7ce4277f01430e051ad7` para a reserva DLQ, `10cf6e0af3e6859cb3a4fc9323af02a3af44c044ca47b067b58ccf3bd07588b3` para sua composição assinada, `4501dab49d767b135c4a7cd5380f41a77e894fb008e0d8b4293508df1abe041e` para o receptor SQS e `73d769405966ce36fd40ac2c506883e56a7955b814653ba8be014c63eff2074e` para o spool privado. Esses testes usam fixtures e não comprovam implantação, integridade AWS, bloqueio de processos antigos ou recuperação operacional.
>
> **Inventário SSM de 10/11:** execução autorizada `95b7ed06-be23-467a-af70-d88d80edd319` na instância `i-088289af2e249c75e` terminou com código 1 por observações incompletas. Um processo Node foi observado com descritores do banco, WAL e SHM abertos; os três arquivos observados tinham modo `0600`. Havia dois contêineres com política `unless-stopped`. O serviço de backup reportou sucesso em sua última execução observada, sem comprovar restauração. O inventário informou 103 observações indisponíveis em processos e resposta incompleta para o timer; portanto não comprova ausência de outros leitores ou escritores, contenção ou estado do timer. O arquivo temporário enviado ao CloudShell foi removido. Uma correção local passou a consultar apenas propriedades aplicáveis ao timer; ainda não foi executada nessa instância.
>
> **Análise posterior da mesma execução:** dos 139 processos listados, 103 não tiveram o executável identificado e nenhum teve o namespace de rede ausente. Os 103 campos de executável ausente correspondem numericamente às 103 observações indisponíveis registradas pelo inventário; não se presume a identidade desses processos nem sua incapacidade de acessar arquivos. A análise releu apenas o resultado SSM existente. A versão local do inventário passou a separar os motivos de indisponibilidade sem converter observações incompletas em sucesso; 46 testes Python passaram. Essa versão alterada não foi executada na instância.
>
> A criação local de novos bancos SQLite e diretórios passou a usar modos privados, com teste dos arquivos WAL e SHM; bancos e diretórios preexistentes não são modificados. A suíte Node completa terminou com código 0, sem contagem no reporter, e a auditoria npm das dependências de produção não identificou advisories. Isso não comprova a configuração da imagem implantada.
>
> **Proteção local do histórico de agendamento:** a criação de fila real agora recusa o pedido quando a tabela de tentativas está ausente, após verificar a aprovação; anteriormente a ausência fazia a consulta ser ignorada. Fixture V2 com SMTP e SES sintéticos confirmou erro 503, nenhum job, rascunho preservado e nenhuma chamada de envio. Os 43 testes dirigidos e a suíte Node completa passaram (reporter de pontos sem contagem). Essa proteção não verifica integridade da tabela, não cerca outras versões e não cobre jobs já colocados na fila; ainda não foi implantada.
>
> **Worker V2 e filas existentes:** o fluxo local agora verifica se a tabela de tentativas existe e se há tentativa da campanha aguardando reconciliação ao reservar um job e ao iniciar a tentativa. Fixtures com SMTP e SES confirmaram pausa da fila e nenhuma chamada ao provedor se a tabela desaparecer; outra confirmou bloqueio ao surgir uma tentativa não reconciliada. Um teste separado confirmou que, se a tabela desaparecer após a reserva, o início é recusado e o registro é marcado como não iniciado. A suíte Node completa passou (reporter de pontos sem contagem); lint e typecheck passaram. A verificação é pontual e não autentica a tabela, não cerca outros processos e não interrompe chamadas já iniciadas. O worker legado e a implantação AWS não receberam essa mudança.
>
> **Falhas de eventos SNS autenticados:** o endpoint local passou a devolver 503 quando não consegue interpretar ou processar o conteúdo SES de uma notificação cuja assinatura foi verificada, em vez de classificar o conteúdo inválido como 400 permanente. Requisições externas malformadas ou assinaturas inválidas continuam recusadas. Os testes específicos e a suíte Node completa passaram; lint e typecheck passaram. Conforme a [política SNS](https://docs.aws.amazon.com/sns/latest/dg/sns-message-delivery-retries.html), 503 permite tentativas limitadas, mas não garante retenção após esgotá-las; a DLQ e o ingresso durável continuam pendentes. A mudança não foi implantada.
>
> **Tipos SES não suportados:** a implementação local agora retorna resultado de nova tentativa para tipos não reconhecidos, inclusive eventos `Open`, em vez de confirmar como ignorados; esse comportamento não implementa métricas de abertura. Os testes incluem nomes que colidem com propriedades de objetos JavaScript. Os testes dirigidos, a suíte Node completa, lint e typecheck passaram; a implementação não persiste esses eventos e pode perdê-los ao esgotar os retries se não houver DLQ. Nenhuma mudança foi implantada na AWS.

O restante desta página é um consolidado histórico de **19/10/2026**, incluindo a [publicação verificada às 22:08](publicacao-fila-contatos-20261019.md), com consulta à AWS, ao host e ao HTTPS naquela data. Os estados de serviços e gates registrados abaixo devem ser verificados novamente antes de qualquer operação. Consulte também o [índice](README.md).

## Escopo

Piloto de uso próprio da RH Cursos, com um proprietário, um banco SQLite, um worker e um remetente configurado no servidor. Comercialização e contas de terceiros permanecem uma evolução futura. Não há cobrança, equipes com papéis, recuperação de senha, MFA, automações com envio real ou tracking real de abertura/clique implementados.

## Últimas evidências por assunto

| Assunto | Estado registrado | Evidência e data |
|---|---|---|
| Publicação | Fila segura e edição de contatos/tags publicadas; host saudável, HTTPS 200 e demo/cadastro públicos fechados | [Release de 19/10](publicacao-fila-contatos-20261019.md); configuração original de SNS em [13/10](implantacao-20261013.md) |
| SES | Produção aprovada, identidade/DKIM verificados; cota registrada de 50.000 destinatários/24h e 14/s | [Pedido aprovado em 13/10](ses-pedido-producao.md); sujeito a nova consulta antes de operar |
| Envio externo | Um teste exclusivo do proprietário aceito pelo SES e confirmado por evento SNS como entregue ao servidor de destino; leitura e caixa principal não comprovadas | [Teste de 13/10](importacao-e-teste-20261013.md) |
| Controles de envio | `SEND_ENABLED=false` e `TEST_SEND_ENABLED=false` conferidos no container; nenhum envio nesta publicação ou na importação de 19/10 | [Verificação de 19/10](publicacao-fila-contatos-20261019.md) |
| Backup | Cópias consistentes antes/depois, integridade e conteúdo da cópia posterior no S3 conferidos; timer ativo | [Release de 19/10](publicacao-fila-contatos-20261019.md); não comprova recuperação integral ou execução diária contínua |
| Código e testes locais | 66 testes backend, 9 E2E Chromium e build aprovados em 19/10 para fila/contatos, com dados sintéticos | [Entrega e logs](implementacao-fila-contatos-20261019.md). Audit de dependências permanece o de [15/10](security-analysis-20261015.md), sem nova consulta |
| Capacidade | Importação e criação de fila para 15 mil contatos fictícios verificadas; não houve transmissão real em volume | [Teste de 12/10](capacidade-15mil.md) |
| Controle de versão | O diretório local consultado não é um repositório Git; há `.gitignore`, mas não histórico Git/CI operacional | Conferência local de 19/10; [guia de desenvolvimento](desenvolvimento.md) |

## Fila e contatos publicados em 19/10

A [entrega de fila e contatos](implementacao-fila-contatos-20261019.md) acrescenta pausa, retomada e cancelamento no painel; proteção de filas reais após reinício/indisponibilidade; edição de nome/tag; seleção e tags em lote de até 1.000 contatos, com detecção de conflito. O público/HTML de jobs existentes e as supressões são preservados. Novos testes estão em `tests/queue-control.test.mjs`, `tests/contact-edit.test.mjs` e `tests/e2e/queue-and-contacts.spec.ts`.

A entrega foi [publicada e verificada](publicacao-fila-contatos-20261019.md), incluindo aplicação das 305 tags na base real, sem habilitação de envio. Resultados e limites dos testes locais estão no relatório da implementação. A revisão anterior tinha 42 testes; a nova execução inclui 24 testes backend adicionais.

## Importação do histórico em 19/10

O [registro privado da operação](../data/imports/historico-20261019/resultado.md) informa 1.683 emails únicos: **1.378 novos importados e 305 duplicados preservados**, além de 38 segmentos históricos conferidos após recarregar a aplicação. O registro declara confirmação expressa de consentimento pelo proprietário. A revisão documental não auditou novamente essa base ou a conversa de autorização.

O total de **2.445 contatos foi contado no banco de produção antes e depois da publicação**. As tags dos 305 duplicados foram aplicadas; todos os 1.683 contatos do manifesto estão classificados. O total elegível por segmento depende também de status/supressão e deve ser conferido ao preparar cada campanha. Campos fora da tag, supressões, jobs e entidades foram preservados.

Cada contato tem uma tag principal. Tema histórico não comprova interesse atual, presença, contratação ou pagamento. Não houve envio de campanha ou teste nessa importação. Não executar novamente o preparador nem a operação administrativa como consequência de atualizar a documentação.

## Pendências antes da primeira campanha para a base

1. Confirmar o endereço físico nas Configurações; seu preenchimento permanecia pendente no último registro específico.
2. Concluir a validação de descadastro com contato autorizado: o teste de 13/10 abriu a confirmação HTTP, sem efetivar o cancelamento.
3. Conferir origem/autorização do público efetivo, conteúdo, links, quantidade, frequência e aprovação da campanha. A declaração de consentimento da importação não é autorização de disparo.
4. Consultar novamente prontidão SES/SNS, fila, backups, espaço e configuração de envio. A liberação é uma operação separada, conforme o [guia operacional](operacao.md).

## Lacunas que a documentação não resolve

Continuam sem evidência de conclusão: versionamento/CI, migrações formais, monitoramento e alertas, ensaio recorrente de recuperação, correções de segurança e controles de dados para terceiros. Os [achados de segurança](security-analysis-20261015.md) permanecem abertos até implementação e nova verificação; escrever um procedimento não reduz sua classificação.

A release de fila/contatos está publicada; os guias e a publicação não constituem autorização para enviar, auditoria jurídica ou atestado de prontidão comercial.
