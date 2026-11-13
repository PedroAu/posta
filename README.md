# Posta

**Documentação:** [índice e guias](docs/README.md) · [estado consolidado em 19/10/2026](docs/estado-do-projeto.md). Resultados de produção citados abaixo são evidências datadas, não uma consulta ao vivo.

Plataforma própria de email marketing em português. MVP funcional local construído a partir da análise dos fluxos públicos de Mailchimp e Brevo. Nome e identidade provisórios.

## Prioridade atual: uso próprio

Decisão confirmada em 11/10/2026: a primeira fase será para uso do proprietário. A sequência de implantação é configurar seu workspace e remetente, conectar o provedor de envio, validar uma campanha de teste, preparar contatos autorizados e acompanhar os envios reais. A estrutura existente de organizações permanece disponível para uma evolução futura.

Cobrança, planos comerciais, onboarding de clientes externos e operação como SaaS ficam para uma fase posterior. Domínio/provedor, hospedagem com HTTPS, backups e eventos SES/SNS já possuem evidência de implantação de 13/10. As pendências de operação e os resultados posteriores estão no estado consolidado.

Em 13/10/2026, o proprietário confirmou o [piloto na RH Cursos](docs/piloto-rh-cursos.md). Implantação AWS, DNS, HTTPS, conexão SES/SNS e login proprietário foram conferidos. Acesso: **https://posta.rhcursos.com.br**, com login obrigatório e cadastro público fechado. A produção SES foi aprovada (50.000 destinatários/24h e 14 por segundo). `SEND_ENABLED=false` mantém campanhas para a base desabilitadas. Um teste técnico expressamente autorizado, restrito ao proprietário por `TEST_SEND_ENABLED`, foi aceito e entregue pelo SES para `pedro@rhcursos.com.br`. O rascunho e a prévia local foram preservados. O endereço físico permanece editável e deve ser preenchido antes de habilitar campanhas. [Correção da importação e evidência do teste](docs/importacao-e-teste-20261013.md).

Em 19/10, o registro privado da importação histórica informa 1.378 novos contatos e 305 duplicados preservados, sem envio nessa operação. Às 22:08, os controles de fila e edição de contatos/tags foram [publicados](docs/publicacao-fila-contatos-20261019.md), as 305 tags pendentes foram aplicadas e a base foi conferida com 2.445 contatos. `SEND_ENABLED=false` e `TEST_SEND_ENABLED=false` foram confirmados no container. Consulte o [estado consolidado](docs/estado-do-projeto.md) para limites e referências.

## Abrir

Node 22.13+ (validado no Node 25.8) e npm:

```sh
npm ci
npm run dev
```

Interface: http://127.0.0.1:4310 · API: http://127.0.0.1:4311

As requisições que alteram `/api` exigem `Origin` correspondente à origem configurada em `APP_URL` (em desenvolvimento também são aceitas as origens locais da interface). Clientes sem `Origin`, como scripts HTTP, devem incluir `X-Posta-Request: 1`; se enviarem `Origin`, ela continua sendo validada. Essa proteção depende de não configurar o proxy para permitir CORS de origens não confiáveis. Os endpoints públicos de descadastro e eventos seguem seus próprios protocolos de autenticação e validação.

A aplicação abre uma demonstração isolada no ambiente de desenvolvimento. Use **Sair da conta → Criar uma conta** para criar um workspace vazio. Senhas exigem 12 caracteres. Dados persistem em `data/posta.sqlite`; cada conta criada recebe sua própria organização. Nunca use a conta demonstrativa para dados operacionais.

## Fluxo funcional

1. Configure empresa, endereço postal e remetente.
2. Cadastre ou importe contatos CSV com consentimento. Colunas: `nome,email,tag` (também aceita `name`). Máximo de 15.000 registros; arquivo até 1.500.000 bytes na interface e campo CSV até 1.500.000 caracteres na API.
3. Edite nome/tag nos detalhes de um contato, ou selecione até 1.000 para alterar tags em lote. A edição preserva cancelamentos e consentimento e exige recarregar em caso de conflito. Crie segmentos por tag; as contagens são dinâmicas.
4. Comece uma campanha ou use um modelo. Configure assunto, prévia, remetente, resposta e público.
5. Edite os blocos, personalize com `{{nome}}`, reorganize pelo mouse ou pelas setas e salve como modelo.
6. Revise; salve um teste local, simule os destinatários ou agende um teste local. A fila requer o processo servidor ligado.
7. Consulte a caixa de teste e os registros de processamento. Cancelados/excluídos mantêm supressão mesmo após reimportação.

Automações: criar jornada com gatilho, espera e email planejado; simulação com trilha de execução. O designer não executa jornadas reais e não envia emails.

## Capacidade de campanhas

CSV de até 15.000 contatos por arquivo (máximo 1.500.000 bytes na interface), com segmentação por tag e campanha geral para todos os inscritos. A fila compartilha a cota SES entre categorias e preserva deduplicação, consentimento e supressões. A [validação com 15 mil contatos fictícios](docs/capacidade-15mil.md) cobre importação e criação da fila, sem envio externo. A cota real e o acesso de produção dependem da AWS.

## Envio real SES e SMTP

Copie `.env.example` para `.env` e configure as variáveis no servidor. O provedor escolhido é `EMAIL_PROVIDER=ses`, em `AWS_REGION=us-east-2`, com remetente `pedro@rhcursos.com.br`. A conta proprietária definida em `SES_OWNER_EMAIL` é a única autorizada a consultar e usar o SES. Use credenciais temporárias pelo perfil local; na EC2 use a role, sem chaves estáticas. Consulte o diagnóstico em Configurações ou por `npm run ses:check`. Envios SES exigem identidade e DKIM verificados, produção aprovada, cota, HTTPS e conexão SNS confirmada para os eventos. Os eventos assinados registram entrega, devolução e reclamação; devoluções permanentes e reclamações suprimem contatos.

Para usar o adaptador anterior, defina `EMAIL_PROVIDER=smtp`. `SEND_ENABLED=false` é o padrão. O envio real exige todos os dados SMTP, `VERIFIED_SENDER_EMAIL` autorizado no seu provedor e `APP_URL` público com HTTPS. A aplicação verifica a configuração, mas **não comprova autorização DNS**: autentique o domínio no provedor antes de habilitar.

A conta demonstrativa nunca pode disparar emails reais. Em uma conta própria, a revisão exige assunto, conteúdo, links HTTP(S), público com consentimento, endereço postal, remetente autorizado e email de resposta. O botão de envio real pede o nome exato da campanha.

Provedor escolhido para o uso próprio: Amazon AWS / SES, região us-east-2. Domínio cadastrado e DKIM verificado após publicação dos CNAMEs na Cloudflare. Na [implantação de 13/10](docs/implantacao-20261013.md), o diagnóstico executado na EC2 com a role temporária confirmou identidade, DKIM e assinatura SNS. A [produção SES foi aprovada](docs/ses-pedido-producao.md); a autorização de envio é separada e segue desabilitada. A [referência de implantação](docs/aws-implantacao.md) contém os templates CloudFormation, os containers e a sequência de configuração.

O adaptador usa TLS, remetente fixado por configuração, corpo renderizado no servidor, link individual de cancelamento e cabeçalhos de cancelamento one-click. A fila grava aceitação SMTP, identificador do provedor e falhas. Aceitação não equivale a entrega. Falha incerta ou processo interrompido não é retentado automaticamente. Na versão publicada em 19/10, filas reais ficam pausadas após reinício; falta de provedor preserva pendentes e exige retomada manual. A [entrega de fila e contatos](docs/implementacao-fila-contatos-20261019.md) foi publicada e verificada na [release de 19/10](docs/publicacao-fila-contatos-20261019.md). Só existe um worker por banco nesta versão.

## Build e verificações

```sh
npm run build
npm test
# Com npm run dev ativo:
npm run test:e2e
node scripts/verify-ui.mjs
npm audit
```

`npm start` serve o build na porta 4311. Por padrão o servidor escuta em loopback; exponha-o apenas atrás de um proxy HTTPS, após preparação de produção. A demonstração fica indisponível em produção. O cadastro público fica desabilitado em produção; na instalação inicial, crie o workspace proprietário localmente e migre somente o banco operacional. A instalação existente já tem banco operacional: não repetir bootstrap ou substituir sua base. O arquivo SQLite e os segredos devem ficar fora do Git; mantenha backups consistentes usando a API de backup do SQLite. Não copie só o arquivo principal enquanto o WAL estiver ativo.

## Escopo e próximas etapas

O registro explícito de consentimento em desenvolvimento usa `GET /api/contacts/:contact/consents` e `POST /api/contacts/:contact/consent-operations/:operationId`, disponíveis somente para a sessão do proprietário configurada por `SES_OWNER_EMAIL` (também em SMTP), para um contato do mesmo tenant e com a migration 0008 instalada. A operação exige UUID v4 e `{ "purpose": "marketing", "evidence": "referencia-da-prova", "consentConfirmed": true }`: `purpose` é um identificador ASCII de 1 a 128 caracteres (`A-Z`, `a-z`, dígitos, ponto, sublinhado, dois-pontos ou hífen) e deve corresponder exatamente à finalidade aplicável; `evidence` é uma referência informada pelo proprietário, não prova verificada pelo sistema. O GET não devolve a evidência. Uma operação de resultado desconhecido pode ser reconciliada por `POST` ao mesmo caminho com sufixo `/close`; esse encerramento impede uma concessão tardia com o mesmo UUID. O POST legado em `/consents` retorna 410. Não é possível registrar concessão para contato suprimido nem deduzi-la automaticamente do histórico. Essas rotas, por si, não habilitam envio; produção e replay seguro continuam dependentes dos controles descritos nas stories.

Para criar jobs reais, a finalidade da revisão aprovada deve ser exatamente esse identificador, e todos os destinatários elegíveis precisam de uma concessão vigente para ele. Uma revisão com finalidade descritiva ou uma inscrição sem concessão explícita bloqueia a fila inteira; crie uma revisão compatível e registre as evidências necessárias. A finalidade e a época vinculadas são revalidadas antes da transmissão. Simulações locais não dependem desse registro.

Implementado: autenticação, separação por organização, contatos/CSV, edição de nome/tag e tags em lote, segmentos por tag, campanhas e duplicação, modelos reutilizáveis, editor por blocos, prévia HTML, fila persistente com pausa/retomada/cancelamento, testes locais/agendamento local, adaptadores SMTP/SES, diagnóstico AWS, eventos SNS assinados, supressão por bounce permanente/complaint, backup SQLite consistente, cancelamento de inscrição, exportação de contatos filtrados e relatórios de processamento. Essas exportações não são uma exportação integral dos dados de um titular.

Para serviço público comercial: recuperação de senha e verificação de email, convites/papéis, limites de conta e quotas, banco gerenciado e filas distribuídas, monitoramento e isolamento por cliente dos webhooks já implantados no piloto, tracking de abertura/clique e privacidade, formulários com double opt-in, editor avançado, filtros compostos, A/B, execução real de automações, assinatura/cobrança, auditoria de operação e deploy. O SMTP nesta versão é compartilhado pelo servidor; remetentes por empresa exigem integração adicional.

[Arquitetura atual e guia de manutenção](docs/brownfield-architecture.md) · [Checklist arquitetural de 15/10/2026](docs/architect-checklist-report-20261015.md) · [Análise de segurança de 15/10/2026](docs/security-analysis-20261015.md) · [Engenharia reversa original](docs/engenharia-reversa.md) · [Evidências históricas de validação](docs/validacao.md)
