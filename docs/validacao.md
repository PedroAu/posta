# Validação — atualização de 12/10/2026

> Registro histórico de 12/10/2026. Publicação, aprovação SES e teste entregue ocorreram depois; os resultados abaixo não foram repetidos em 19/10. A auditoria de dependências de 15/10 registrou achados de desenvolvimento posteriores. Consulte o [estado consolidado](estado-do-projeto.md) e o [índice](README.md).

Verificação em 12/10: build concluído e 33 testes de backend passaram, incluindo importação e fila com 15.000 contatos fictícios. A imagem Docker foi reconstruída e validou o cadastro em Node 22.23.3. O adaptador Amazon SES, a verificação de assinaturas SNS e o backup SQLite foram exercitados com dados controlados.

Na verificação anterior da interface, 6 testes de ponta a ponta e 21 telas/estados passaram; não foram repetidos após a ampliação do CSV. Nesta alteração, o diálogo de importação foi conferido no navegador. A auditoria anterior de dependências não encontrou vulnerabilidades conhecidas no momento da execução.

Os três CNAMEs foram adicionados à Cloudflare e resolveram publicamente. O console SES confirmou `rhcursos.com.br` como verificado e o DKIM como Successful em `us-east-2`. A captura está em [domínio verificado](evidence/ses-domain-verified.jpg).

O container Node 22 respondeu ao teste de produção local, com demonstração e cadastro público desabilitados. O template CloudFormation passou no cfn-lint; o pacote de implantação está preparado, sem criação de infraestrutura ou publicação. Veja [implantação AWS](aws-implantacao.md), [backend SES](evidence/ses-backend-tests.log), [build SES](evidence/ses-build.log) e [validação CloudFormation](evidence/cloudformation-lint.json).

## Evidências

| Verificação | Resultado | Registro |
| --- | --- | --- |
| TypeScript e build Vite | PASS | [Build](evidence/capacity-build.log) |
| Autenticação, isolamento, consentimento, CSV, supressões, fila, agendamento, SQLite, HTML, SES, assinaturas SNS e backup | 33 PASS | [Backend](evidence/capacity-backend-tests.log) |
| Editor, modelos, simulação, importação, segmentos, jornadas, cadastro/login, estados de carregamento/erro e recuperação | 6 PASS | [Playwright](evidence/e2e-tests.log) |
| 21 telas/estados, 1440×900 e 390×844 | Nenhuma violação Axe WCAG A/AA detectada, nenhum erro JavaScript, nenhum overflow horizontal da página | [Acessibilidade](evidence/accessibility-pages.json) |
| Navegação por teclado, foco visível, foco e Escape em diálogos, layout e mensagens longas | Revisados no navegador | [Editor](evidence/editor-1440.png), [Celular](evidence/dashboard-390.png) |
| Build servido em modo de produção, com demonstração desligada | HTTP 200, fontes locais e nenhuma falha no console | [Login em produção local](evidence/production-login.png) |
| Registro exigido pela skill ECC de design | Completo após revisão visual | [Contrato e evidências](evidence/design-evidence.json) |

A importação de um CSV de 15.000 contatos fictícios e a fila em três categorias foram validadas, incluindo deduplicação, cancelamento, isolamento e reserva compartilhada de cota. Veja [capacidade de 15 mil](capacidade-15mil.md). Essa verificação não executou o worker nem enviou emails.

## Estados exercitados

- Carregamento: API de sessão atrasada no teste, estrutura estável e mensagem visível ([captura](evidence/loading.png)).
- Vazio: conta nova com base própria vazia e ação de cadastro ([captura](evidence/empty-workspace.png)).
- Erro: falha simulada ao salvar, assunto e nome preservados; segunda tentativa salva corretamente ([captura](evidence/error-preserved.png)).
- Parcial: provedor ausente informado na revisão; envio real indisponível e teste local disponível ([captura](evidence/review-1440.png)).
- Sucesso: prévia persistida e feedback visível; HTML final confirmado na caixa local ([captura](evidence/success-preview.png), [caixa](evidence/inbox-desktop.png)).
- Permissão: login após saída, sessão invalidada, API anônima retorna 401 e acessos entre organizações retornam 404 ([captura](evidence/auth-desktop.png)).

## Limites da verificação de 12/10

Os transportes SMTP e SES foram testados com adaptadores controlados, sem envio externo. DNS e identidade SES foram confirmados ao vivo; a política IAM aprovada foi aplicada ao usuário de desenvolvimento. A sessão IAM foi renovada e a aplicação consultou o SES sem erro, com identidade e DKIM confirmados. A saída do sandbox, o endpoint HTTPS e a assinatura SNS ainda precisam ser concluídos. Não houve deploy público nem confirmação de entrega real. Aceitação pelo provedor, entrega, bounce e abertura são conceitos diferentes. Tracking e execução real de jornadas permanecem fora desta versão.

As verificações do Axe cobrem regras automáticas; não certificam toda a acessibilidade. O comportamento responsivo foi exercitado em navegador Chromium, nos tamanhos registrados; não foi validado em todos os navegadores e leitores de tela.

A CSP mantém `script-src 'self'`. `style-src 'unsafe-inline'` é uma exceção de compatibilidade para cores escolhidas no editor e HTML de email em iframe isolado; a evolução para produção deve separar a política das prévias e migrar estilos dinâmicos para classes/folhas com nonce. Não há `unsafe-eval` nem execução de HTML arbitrário de usuário no aplicativo.
