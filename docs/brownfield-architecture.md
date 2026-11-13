# Posta — arquitetura brownfield

> Base técnica de 15/10, reconciliada com código e publicação em 19/10/2026  
> Versão do documento: 1.3  
> Escopo: aplicação completa para o piloto de uso próprio da RH Cursos  
> Público: manutenção técnica, operação e agentes de desenvolvimento

## Introdução

Este documento descreve a arquitetura da cópia local da Posta; o [estado consolidado](estado-do-projeto.md) reúne as evidências operacionais datadas. Ele reúne a arquitetura do código local, a configuração de implantação e as evidências operacionais mais recentes. Também registra limitações, decisões provisórias e pontos que não devem ser interpretados como capacidades prontas.

A Posta é uma aplicação de email marketing em português, construída inicialmente para uso próprio da RH Cursos. O sistema permite administrar contatos, segmentos, campanhas, modelos, prévias, simulações, filas e eventos de entrega do Amazon SES. A aplicação contém isolamento lógico por organização, mas o ambiente publicado está configurado para um único proprietário, um único banco, um único worker e um único remetente SES.

### Escopo e fontes de verdade

Não existe um PRD formal. O escopo atual deriva de `README.md`, `docs/PRODUCT-BRIEF.md`, `docs/piloto-rh-cursos.md` e do comportamento implementado no código.

Use o [índice documental](README.md) para identificar o documento responsável por cada assunto. Código e testes definem o comportamento local; configuração declarada não comprova implantação. Evidência datada da release/host define o que foi observado em produção. Um nome `current.json` não torna a evidência mais recente que outro registro.

O [estado consolidado](estado-do-projeto.md) separa implantação/teste de 13/10, verificação técnica de 15/10 e importação de histórico de 19/10. A [release de 19/10](publicacao-fila-contatos-20261019.md) acrescenta verificação do host/HTTPS e da aplicação das 305 tags, com ambos os controles de envio desabilitados. A cópia local ainda não é um repositório Git; não se deve chamar seus arquivos de versionados.

### Registro de alterações

| Data | Versão | Alteração | Autor |
| --- | --- | --- | --- |
| 19/10/2026 | 1.3 | Publicação verificada no host/HTTPS, 305 tags aplicadas e ambos os controles de envio desabilitados | Codex |
| 19/10/2026 | 1.2 | Fila com pausa/retomada/cancelamento e edição de contatos/tags implementadas e testadas localmente | Codex |
| 19/10/2026 | 1.1 | Reconciliação documental, contrato HTTP e referências operacionais; sem novos testes ou deploy | Codex |
| 15/10/2026 | 1.0 | Análise brownfield inicial e consolidação da arquitetura atual | Aria / Codex |

## Referência rápida

### Arquivos críticos

| Área | Arquivo | Responsabilidade |
| --- | --- | --- |
| Entrada do servidor | `server/index.mjs` | Inicia Express e o ciclo do worker a cada dois segundos. |
| API e orquestração | `server/app.mjs` | Autenticação, rotas, filas, agendamento, descadastro e webhook SES. |
| Persistência | `server/db.mjs` | Cria o esquema SQLite, operações multi-organização e dados demonstrativos. |
| Regras de domínio | `server/domain.mjs` | Validação de contatos/campanhas, renderização e prontidão. |
| Importação | `server/contact-import.mjs` | Leitura de CSV, aliases de colunas e linhas físicas de erro. |
| Provedores | `server/provider.mjs` | Diagnóstico e envio por SES ou SMTP. |
| Eventos SES | `server/ses-events.mjs` | Verificação criptográfica SNS e registro de entrega, bounce e complaint. |
| Aplicação React | `src/App.tsx` | Shell, autenticação, dashboard e páginas administrativas. |
| Editor | `src/Composer.tsx` | Fluxo de criação, conteúdo, revisão, prévia, teste e envio. |
| Automações | `src/Automations.tsx` | Designer e simulação de jornadas. |
| Tipos do cliente | `src/types.ts` | Contratos usados pelo frontend. |
| Infraestrutura principal | `infra/aws/posta-host.json` | EC2, EIP, S3, role, profile e security group. |
| Eventos | `infra/aws/posta-events.json` | KMS, SNS, configuration set SES e destino de eventos. |
| Runtime | `infra/aws/compose.yaml` | Containers da aplicação e Caddy. |
| Backup | `scripts/backup-sqlite.py` | Backup consistente do SQLite e `integrity_check`. |
| Testes principais | `tests/platform.test.mjs` | Contratos da API, envio, filas, isolamento e segurança. |

### Comandos principais

```bash
npm ci
npm run dev
npm test
npm run build
npm run test:e2e
node scripts/verify-ui.mjs
npm run ses:check
```

## Arquitetura de alto nível

```mermaid
flowchart LR
    U[Operador RH Cursos] -->|HTTPS e cookie de sessão| CF[Cloudflare]
    CF --> C[Caddy]
    C --> A[Express + frontend React]
    A --> DB[(SQLite em WAL)]
    A --> W[Worker embutido]
    W --> SES[Amazon SES v2]
    SES --> SNS[Amazon SNS]
    SNS -->|Webhook assinado| A
    A --> S3[(S3 privado de backups e releases)]
    EC2[EC2 com role temporária] --- A
```

O frontend compilado e a API compartilham o mesmo processo de aplicação em produção. O Caddy termina HTTPS no host de origem; a Cloudflare atua como proxy público. O banco SQLite é montado fora do container em `/opt/posta/data`. O worker roda dentro do processo Node e consulta a fila persistida no mesmo banco.

### Características do sistema

- Monólito modular em um único pacote npm.
- SPA React com navegação por hash e API REST privada.
- Persistência SQLite síncrona usando `node:sqlite` e modo WAL.
- Entidades flexíveis em JSON para campanhas, segmentos, modelos e automações.
- Tabelas dedicadas para usuários, sessões, contatos, supressões, jobs e feedback.
- Processamento assíncrono por polling local, sem broker externo.
- Adaptadores globais de SES e SMTP, configurados por variáveis de ambiente.
- Infraestrutura AWS declarada em dois templates CloudFormation JSON.

## Stack técnica real

Versões abaixo resolvidas no `package-lock.json` em 15/10/2026.

| Categoria | Tecnologia | Versão resolvida | Observação |
| --- | --- | --- | --- |
| Runtime | Node.js | 22+ | `package.json` exige 22.13 ou superior; imagem usa Node 22. |
| Frontend | React / React DOM | 19.3.0 | SPA sem framework de roteamento. |
| Build frontend | Vite | 7.3.7 | Proxy local para API e rotas públicas de descadastro. |
| Linguagem do cliente | TypeScript | 5.9.3 | Backend permanece em módulos JavaScript ESM. |
| API | Express | 5.3.0 | API e arquivos estáticos no mesmo processo. |
| Validação | Zod | 4.6.6 | Valida entradas HTTP e eventos SES. |
| Banco | SQLite via `node:sqlite` | fornecido pelo Node | Acesso síncrono e um banco por implantação. |
| Email | AWS SDK SES v2 / SNS | 3.1149.0 | Credenciais temporárias por role na EC2. |
| SMTP alternativo | Nodemailer | 10.1.0 | Fallback global, não configurado por organização. |
| CSV | csv-parse | 7.0.3 | Até 15.000 linhas e 1,5 MB por requisição. |
| Segurança HTTP | Helmet / express-rate-limit | 8.3.0 / 8.7.1 | CSP, headers e limites de requisição. |
| Testes | Node Test / Playwright / Axe | nativo / 1.56+ / 4.10+ | Backend, ponta a ponta e acessibilidade automatizada. |
| Proxy | Caddy 2 Alpine | tag móvel | A imagem não está fixada por digest. |
| Infraestrutura | CloudFormation | JSON | Templates separados para host e eventos. |

## Estrutura do projeto

```text
Emails/
├── server/                  # API, domínio, banco, provedores e eventos
├── src/                     # SPA React, editor e estilos
├── tests/                   # Testes backend, SNS, backup e E2E
├── scripts/                 # Operação, backup, SES, AWS e QA visual
├── infra/
│   ├── aws/                 # CloudFormation, Compose, Caddy e Guard
│   └── iam/                 # Políticas IAM de runtime e diagnóstico
├── docs/                    # Decisões, piloto, implantação e evidências
├── data/                    # Banco e releases locais; fora do Docker/Git
├── Dockerfile               # Build multiestágio e runtime sem root
├── package.json
└── vite.config.ts
```

Este diretório não possui um repositório Git detectável. A rastreabilidade atual depende de documentos, manifestos, hashes de release e evidências salvas. Isso é insuficiente para uma operação comercial com equipe.

## Backend e API

### Inicialização

`server/index.mjs` cria a aplicação, escuta em `PORT`/`BIND_HOST` e chama `tick()` a cada dois segundos. O intervalo usa `unref()`, portanto não mantém sozinho o processo vivo. Em produção, `server/app.mjs` também serve `dist/`.

### Autenticação e sessão

- Cadastro público e demonstração são habilitados apenas fora de produção, salvo configuração mais restritiva.
- Senhas são armazenadas com `scrypt`, salt aleatório de 16 bytes e comparação constante.
- A sessão usa token aleatório de 32 bytes persistido no SQLite por sete dias.
- O cookie é `HttpOnly`, `SameSite=Strict` e `Secure` quando `APP_URL` usa HTTPS.
- Operações mutáveis com cabeçalho `Origin` são aceitas apenas a partir da origem configurada; em desenvolvimento também são aceitas as duas origens locais.
- A API aplica limite geral de 300 requisições/minuto e 30 tentativas de autenticação a cada 15 minutos.
- Não existem recuperação de senha, verificação de email, MFA, papéis ou convites.

### Superfície HTTP

| Método e rota | Autenticação | Função |
| --- | --- | --- |
| `GET /api/health` | Pública | Healthcheck do container. |
| `GET /api/session` | Pública | Sessão atual e disponibilidade de demo/cadastro. |
| `POST /api/auth/demo` | Pública, limitada | Cria workspace demonstrativo em desenvolvimento. |
| `POST /api/auth/register` | Pública, limitada | Cria organização e proprietário quando permitido. |
| `POST /api/auth/login` | Pública, limitada | Autentica e cria sessão. |
| `POST /api/auth/logout` | Cookie | Exclui a sessão. |
| `GET /api/state` | Obrigatória | Retorna todo o estado necessário pela SPA. |
| `PUT /api/settings` | Obrigatória | Atualiza empresa, endereço e remetente. |
| `POST /api/provider/check` | Proprietário SES | Atualiza diagnóstico SES/SNS. |
| `POST /api/contacts` | Obrigatória | Cria contato com validação de consentimento. |
| `POST /api/contacts/import` | Obrigatória | Importa conteúdo CSV e devolve erros por linha. |
| `PATCH /api/contacts/:id` | Obrigatória | Cancela a inscrição ou edita nome/tag com comparação dos valores anteriores. |
| `PATCH /api/contacts/tags` | Obrigatória | Troca tag em lote atômico de até 1.000 contatos; detecta conflitos. |
| `DELETE /api/contacts/:id` | Obrigatória | Suprime e remove o contato ativo. |
| `POST /api/segments` | Obrigatória | Cria segmento baseado em tag. |
| `POST /api/templates` | Obrigatória | Salva modelo de blocos. |
| `POST /api/campaigns` | Obrigatória | Cria rascunho. |
| `PUT /api/campaigns/:id` | Obrigatória | Atualiza rascunho ou campanha agendada. |
| `POST /api/campaigns/:id/duplicate` | Obrigatória | Cria nova versão editável. |
| `GET /api/campaigns/:id/review` | Obrigatória | Calcula requisitos e público elegível. |
| `GET /api/campaigns/:id/preview` | Obrigatória | Renderiza HTML para prévia. |
| `POST /api/campaigns/:id/test` | Obrigatória | Salva prévia local sem envio. |
| `POST /api/campaigns/:id/send-test` | Proprietário SES | Envia um teste real e único ao proprietário. |
| `POST /api/campaigns/:id/simulate` | Obrigatória | Enfileira execução local simulada. |
| `POST /api/campaigns/:id/send` | Obrigatória + gates | Enfileira campanha real quando habilitada. |
| `POST /api/campaigns/:id/pause` | Obrigatória | Pausa a fila e preserva os pendentes. |
| `POST /api/campaigns/:id/resume` | Obrigatória + gates | Retoma somente pendentes existentes, sem reinserir jobs. |
| `POST /api/campaigns/:id/cancel` | Obrigatória | Cancela pendentes e preserva resultados anteriores. |
| `POST /api/campaigns/:id/schedule` | Obrigatória | Agenda somente uma simulação local. |
| `GET /api/inbox/:id` | Obrigatória | Lê mensagem do mesmo tenant. |
| `POST /api/automations` | Obrigatória | Salva jornada em rascunho. |
| `POST /api/automations/:id/simulate` | Obrigatória | Produz trilha, sem envio. |
| `DELETE /api/:kind/:id` | Obrigatória | Exclui rascunhos e entidades permitidas. |
| `GET/POST /u/:token` | Token público | Mostra confirmação e processa descadastro. |
| `POST /u/:token/one-click` | Token público | Descadastro RFC 8058. |
| `POST /webhooks/ses` | Assinatura SNS | Recebe confirmação e eventos SES. |

O [contrato HTTP manual](api.md) documenta entradas, saídas, limites e erros. Não existe especificação OpenAPI, versionamento de API, paginação ou coleção Postman. O cliente depende diretamente da forma atual de `/api/state`.

## Modelo de dados

O esquema é criado diretamente em `server/db.mjs` por `CREATE TABLE IF NOT EXISTS`; não há ferramenta de migração nem tabela de versões do esquema.

| Tabela | Finalidade | Observações |
| --- | --- | --- |
| `tenants` | Organização e configurações | `settings` é JSON. |
| `users` | Usuários autenticáveis | Email é único globalmente; não há papéis. |
| `sessions` | Tokens com expiração | Não há rotina periódica de limpeza. |
| `entities` | Campanhas, segmentos, modelos e automações | Conteúdo em JSON, escopado por tenant e tipo. |
| `contacts` | Base de contatos | Unicidade por tenant e email. |
| `suppressions` | Bloqueio durável de destinatários | Sobrevive à exclusão e reimportação. |
| `jobs` | Fila e histórico por destinatário | Unicidade por campanha, contato e modo. |
| `provider_events` | Deduplicação de eventos SNS | Chave pelo ID da mensagem SNS. |
| `job_feedback` | Último feedback por job | Prioridade complaint > bounce > delivery. |
| `meta` | Chave de assinatura e estado operacional | Guarda confirmação SNS pendente. |

### Isolamento

As consultas de negócio usam `tenant` como escopo. Testes cobrem leitura, atualização, duplicação e exclusão cruzadas. Esse isolamento está na camada da aplicação; SQLite não oferece políticas equivalentes a RLS. Um erro futuro que omita o filtro de tenant pode expor dados.

### Transações

Cadastro, importação, enfileiramento e processamento de eventos usam transações explícitas. A API é executada no mesmo processo que o acesso síncrono ao SQLite, portanto operações grandes bloqueiam temporariamente o event loop.

## Fluxo de contatos e consentimento

1. O operador cria um contato ou envia o conteúdo de um CSV.
2. O servidor normaliza email, valida nome/tag e exige `consent=true` para inscritos.
3. A importação reconhece aliases em português e inglês, BOM UTF-8 e delimitadores vírgula, ponto e vírgula ou tabulação.
4. Duplicados são ignorados e linhas inválidas retornam número e mensagem.
5. Antes de inserir, o servidor consulta `suppressions`; emails suprimidos voltam como `unsubscribed`.
6. Exclusão de contato também cria supressão e cancela jobs ainda enfileirados.

Limites atuais: arquivo até 1.500.000 bytes na interface, campo CSV até 1.500.000 caracteres na API, corpo JSON até 2 MB e 15.000 registros por arquivo. O conteúdo inteiro chega como string JSON, é parseado na memória e inserido de forma síncrona em uma transação.

A edição individual muda somente nome/tag, com comparação dos valores anteriores. Lotes de tags são transacionais e recusam conflitos ou contatos de outro tenant sem alteração parcial. O público/HTML já materializado em jobs não muda com a edição; segmentos e filas futuras usam os campos novos.

## Fluxo de campanha e envio

```mermaid
sequenceDiagram
    participant O as Operador
    participant API as Express
    participant DB as SQLite
    participant W as Worker
    participant SES as Amazon SES
    participant SNS as Amazon SNS

    O->>API: salvar e revisar campanha
    API->>DB: validar público, consentimento e supressões
    O->>API: confirmar nome e solicitar envio
    API->>DB: criar um job por destinatário
    W->>DB: obter jobs queued
    W->>SES: SendEmail sem retentativa automática
    SES-->>W: MessageId
    W->>DB: accepted + provider_id
    SES->>SNS: delivery, bounce ou complaint
    SNS->>API: webhook assinado
    API->>DB: feedback e eventual supressão
```

### Gates de campanha real

Uma campanha só fica pronta quando possui assunto, remetente, resposta, conteúdo, público consentido, endereço postal físico, links HTTP(S) válidos e provedor compatível. No SES também são exigidos:

- `SEND_ENABLED=true`;
- conta proprietária correta;
- URL pública HTTPS;
- produção SES ativa;
- identidade e DKIM verificados;
- cota disponível;
- configuration set com DELIVERY, BOUNCE e COMPLAINT;
- assinatura SNS HTTPS confirmada.

O ambiente publicado mantém `SEND_ENABLED=false` e `TEST_SEND_ENABLED=false`, conferidos na release de 19/10. Quando autorizado e habilitado separadamente, `TEST_SEND_ENABLED=true` abre apenas o fluxo dedicado a `pedro@rhcursos.com.br`. Ele exige contato consentido, remetente correto, pipeline SES/SNS pronto e um único teste por rascunho.

### Semântica dos estados

- `queued`: persistido e aguardando worker.
- Campanha `paused`: conserva pendentes; retomada explícita.
- `cancelled`: campanha encerrada ou job pendente cancelado; não recolhe mensagens já aceitas.
- `processing`: chamada ao provedor em curso.
- `accepted`: o provedor retornou um identificador.
- `delivered`: SNS informou entrega ao servidor de destino.
- `bounced` / `complained`: feedback negativo; permanente/complaint gera supressão.
- `failed`: falha conhecida ou resultado ambíguo.
- `simulated` / `preview`: processamento local sem email externo.

Aceitação, entrega ao servidor, caixa de entrada e leitura são eventos diferentes. A aplicação não mede abertura ou clique reais.

### Controle durável de fila

Campanhas queued podem ficar paused ou cancelled. A pausa conserva jobs queued; a seleção do worker faz join com o estado da campanha para não processá-los nem bloquear outras campanhas. Cancelamento muda somente jobs queued para cancelled; uma transmissão em curso pode terminar. Controles se repetem de forma idempotente no mesmo estado; retomada usa revisão do estado após consulta SES e nunca reinsere jobs.

Reiniciar pausa campanhas reais queued; pausas existentes são preservadas. Provedor indisponível pausa pendentes em vez de falhá-los. O worker revalida campanha/job/contato/supressão após consultas assíncronas. Os metadados de controle ficam no JSON existente, sem mudança de esquema; isso não é um log de auditoria completo. A topologia continua limitada a um worker por banco.

### Política de retentativa

O SDK usa `maxAttempts: 1`. Jobs que estavam em `processing` após reinício viram `failed`. Falhas ambíguas não são reenviadas automaticamente porque `SendEmail` não recebe uma chave de idempotência. Esse comportamento reduz duplicação, mas exige reconciliação manual com o provedor.

## Eventos SES/SNS

O webhook aceita somente o tópico configurado, versões de assinatura 1 ou 2 e certificados HTTPS no hostname regional exato do SNS. Ele rejeita redirecionamentos, credenciais na URL, portas, query strings, certificados grandes/expirados, timestamps futuros e assinaturas inválidas.

Eventos são correlacionados por `provider_id` e email. Um evento que chega antes do commit de aceitação recebe resposta 503 quando o job ainda está `processing`, permitindo retentativa do SNS. Eventos duplicados são ignorados. Bounce permanente e complaint suprimem o destinatário.

A confirmação inicial de assinatura não é seguida automaticamente. O token assinado é guardado no banco e um operador executa `scripts/confirm-sns.mjs` após conferir o endpoint.

## Frontend

A SPA usa estado local React e consulta `/api/state` como snapshot integral. A navegação é feita por `location.hash`. As páginas são:

- Visão geral;
- Campanhas e editor em três etapas;
- Contatos e importação CSV;
- Segmentos por tag;
- Modelos de email;
- Automações simuladas;
- Relatórios;
- Caixa de teste;
- Configurações e diagnóstico do provedor.

O editor suporta título, texto, imagem, botão e divisor. O HTML final é renderizado no servidor; texto é escapado e URLs são restritas a HTTP(S). A prévia usa o mesmo renderer.

`src/App.tsx` tem mais de 2.200 linhas e `src/styles.css` mais de 3.100. Essa concentração aumenta o custo de revisão, dificulta testes unitários de componentes e torna regressões visuais mais prováveis.

Os relatórios combinam contagens reais de jobs com métricas demonstrativas em campanhas seed. A interface informa que abertura e clique são demonstrativos. Não tratar esses campos como telemetria de produção.

## Automações

O módulo permite desenhar gatilho, espera e email, salvar o rascunho e simular uma trilha. Não existe executor de jornadas, scheduler de passos ou envio automático. `runs` conta simulações, não execuções reais.

## Implantação atual

O último estado operacional registrado é de 13/10/2026:

- URL pública `https://posta.rhcursos.com.br`;
- AWS `us-east-2`, conta registrada nas evidências do projeto;
- instância EC2 ARM `t4g.small` com disco gp3 de 20 GiB;
- Elastic IP e Cloudflare com TLS estrito para o hostname;
- container Node sem root, filesystem somente leitura, capacidades removidas e `no-new-privileges`;
- Caddy como proxy reverso;
- banco persistente em `/opt/posta/data/posta.sqlite`;
- S3 privado com criptografia, versionamento e ciclo de vida;
- administração por SSM e role EC2 com credenciais temporárias;
- SNS criptografado por KMS;
- SES production access aprovado, cota registrada de 50.000 destinatários/24h e 14/s;
- cadastro público e demonstração desativados;
- campanhas reais desativadas;
- um teste autorizado aceito pelo SES e marcado como entregue pelo SNS.

Essas informações são evidência datada, não monitoramento ao vivo. Antes de mudanças operacionais, consulte novamente a AWS e o host.

### Containers

O build Docker é multiestágio. A etapa de build executa `npm ci`, compila a SPA e remove dependências de desenvolvimento. O runtime copia somente módulos de produção, frontend, backend e scripts operacionais selecionados. O processo roda como usuário `node` e possui healthcheck HTTP.

O Compose limita a aplicação a 768 MB, rotaciona logs e persiste apenas o banco. Não há serviço separado para worker, métricas ou logs centralizados.

### Backup e restauração

`scripts/backup-sqlite.py` usa a API de backup do SQLite, inclui dados presentes no WAL, executa `PRAGMA integrity_check` e grava o arquivo com modo `0600`. A implantação registra timer diário, retenção local de sete dias e expiração S3 dos objetos atuais após 30 dias.

Um teste anterior validou a integridade de uma cópia de backup real restaurada; isso não comprova recuperação integral do serviço. O [procedimento de recuperação](recuperacao-e-incidentes.md) descreve contenção, reconciliação, restauração e retorno. A aplicação não possui restauração automática, painel de backup ou teste recorrente de recuperação.

## Configuração

| Variável | Uso | Regra operacional |
| --- | --- | --- |
| `PORT`, `BIND_HOST` | Listener HTTP | Produção usa 4311 e `0.0.0.0` dentro do container. |
| `APP_URL` | Origem, cookies e links públicos | Deve ser HTTPS público para envio real. |
| `DATABASE_PATH` | Arquivo SQLite | Precisa apontar para volume persistente. |
| `DEMO_ENABLED` | Workspace demonstrativo | `false` em produção. |
| `REGISTRATION_ENABLED` | Cadastro público | `false` em produção. |
| `TRUST_PROXY` | IP atrás do proxy | `1` no Compose. |
| `SEND_ENABLED` | Gate de campanhas reais | Permanece `false` no piloto. |
| `TEST_SEND_ENABLED` | Gate do teste proprietário | Restrito pelo servidor ao proprietário. |
| `EMAIL_PROVIDER` | `ses` ou `smtp` | SES é o provedor atual. |
| `VERIFIED_SENDER_EMAIL` | Remetente autorizado | Precisa coincidir com a campanha. |
| `SES_OWNER_EMAIL` | Conta proprietária | Controla diagnóstico e envio SES. |
| `AWS_REGION` | Região AWS | Atual: `us-east-2`. |
| `AWS_PROFILE` | Perfil local | Não usar na EC2; a role fornece credenciais. |
| `SES_IDENTITY` | Domínio ou email SES | Atual: `rhcursos.com.br`. |
| `SES_CONFIGURATION_SET` | Publicação de eventos | Atual: `posta-marketing`. |
| `SES_SNS_TOPIC_ARN` | Tópico confiável | Obrigatório para validar o webhook. |
| `SES_SNS_SUBSCRIPTION_ARN` | Assinatura HTTPS | Obrigatória para prontidão. |
| `SMTP_*` | Fallback SMTP | Configuração global e server-side. |

Segredos pertencem ao arquivo de ambiente privado ou à cadeia de credenciais temporárias. `.env`, banco, evidências sensíveis e `production.env` são excluídos do contexto Docker.

## Desenvolvimento local

1. Instale Node 22.13 ou superior.
2. Execute `npm ci`.
3. Copie `.env.example` para `.env` e mantenha `SEND_ENABLED=false`.
4. Execute `npm run dev`.
5. Abra `http://127.0.0.1:4310`.

O Vite encaminha `/api` e `/u` para `http://127.0.0.1:4311`. O webhook `/webhooks/ses` não está no proxy local do Vite; testes desse endpoint usam a API diretamente.

## Testes e validação

A [entrega local de fila e contatos](implementacao-fila-contatos-20261019.md) registra os testes posteriores de 19/10. Resultados abaixo são os da avaliação anterior.

### Última execução técnica documentada — 15/10

Em 15/10/2026, após a instalação das dependências de desenvolvimento AIOX e ECC:

- `npm test`: 42 testes backend aprovados;
- `npm run build`: aprovado;
- `npm audit --omit=dev`: zero vulnerabilidades conhecidas na árvore de produção;
- AIOX 5.4.1 introduz cinco alertas altos apenas na árvore de desenvolvimento, sem correção publicada pelo mantenedor naquele momento.

### Cobertura funcional existente

- autenticação, sessão e bloqueio de origens;
- isolamento entre organizações;
- consentimento, CSV, duplicados e supressões;
- fila, agendamento local e estados ambíguos;
- SMTP e SES com adaptadores controlados;
- teste real restrito ao proprietário e concorrência;
- assinatura SNS real RSA v1/v2 e segurança do certificado;
- delivery, bounce, complaint e deduplicação;
- backup consistente com WAL;
- importação/fila sintética de 15.000 contatos;
- seis cenários E2E existentes;
- auditoria Axe anterior em desktop e celular.

Os 42 testes backend não enviam campanhas reais e usam SES/SNS simulados, exceto pelas evidências separadas do teste proprietário executado em 13/10/2026. Os E2E e a auditoria visual não foram repetidos após cada alteração posterior.

### Lacunas de qualidade

- Não há script `lint` nem script `typecheck` separado no `package.json`; o build executa TypeScript.
- Não há cobertura percentual configurada.
- Não há CI/CD detectável neste diretório.
- Não há teste automatizado de restauração no host publicado em cada release.
- Não há teste de carga do worker, envio real em volume ou concorrência de vários operadores.
- Não há pentest independente.
- Não há validação contínua em navegadores além do Chromium registrado.

## Dívida técnica e riscos conhecidos

### Prioridade alta

1. **Controle de versão ausente:** o diretório não é um repositório Git. Mudanças e rollbacks dependem de pacotes e hashes manuais.
2. **Banco sem migrações:** alterações de esquema são aplicadas por `CREATE TABLE IF NOT EXISTS`; evoluções incompatíveis exigirão procedimento próprio.
3. **API, worker e banco no mesmo processo:** trabalho síncrono ou importações grandes afetam todas as requisições.
4. **Worker único:** não há lease distribuído, concorrência horizontal ou broker; duas réplicas sobre o mesmo banco não são uma topologia suportada.
5. **Isolamento somente na aplicação:** todas as consultas novas precisam manter o filtro de tenant.
6. **Autenticação incompleta para SaaS:** não existem MFA, recuperação, verificação de email, papéis, convites ou auditoria administrativa.
7. **Provedor global:** SES/SMTP e remetente pertencem ao servidor, não a cada organização.
8. **Observabilidade limitada:** logs em console/JSON local, sem métricas, tracing, alertas ou painel operacional.

### Prioridade média

1. `/api/state` carrega listas inteiras e até 500 jobs; não há paginação.
2. `entities.data` armazena JSON sem validação no banco e sem consultas estruturadas.
3. `App.tsx` e `styles.css` concentram grande parte da aplicação.
4. Sessões expiradas e históricos antigos não possuem limpeza automática.
5. A fila armazena uma cópia completa do HTML por destinatário, aumentando o banco.
6. O worker consulta até 20 jobs a cada dois segundos, mas processa no máximo um SES por ciclo. A vazão efetiva fica abaixo da cota de 14/s.
7. O agendamento atual sempre cria execução local; não agenda campanhas reais.
8. A imagem `caddy:2-alpine` não está presa a digest.
9. Não existe OpenAPI, contrato gerado ou versionamento de endpoint.
10. A pasta de evidências mistura registros atuais e históricos, exigindo leitura cuidadosa das datas.

### Capacidades ainda simuladas ou ausentes

- execução real de automações;
- tracking real de abertura e clique;
- testes A/B;
- formulários públicos e double opt-in;
- cobrança, planos e limites comerciais;
- múltiplos remetentes/contas SES;
- papéis de equipe e fluxo de aprovação;
- limpeza/retention configurável pela interface;
- alta disponibilidade e recuperação automática.

## Regras para mudanças seguras

1. Nunca habilitar `SEND_ENABLED` como consequência de uma implantação técnica.
2. Não reenviar automaticamente jobs com resultado ambíguo.
3. Preservar `suppressions` ao excluir ou reimportar contatos.
4. Toda consulta de dados privados deve incluir o tenant autenticado.
5. Não mover credenciais AWS para o banco, frontend ou imagem; manter a role temporária.
6. Alterações no renderer precisam manter escaping, URLs seguras e descadastro individual.
7. Alterações em SES/SNS precisam preservar assinatura, allowlist do tópico e deduplicação.
8. Fazer backup consistente e verificar o change set antes de mudanças no host, volume ou banco.
9. Diferenciar aceitação do provedor, entrega ao servidor, caixa de entrada e leitura.
10. Não anunciar capacidade SaaS, SLA ou entrega garantida com base no piloto atual.

## Operação e diagnóstico

Procedimentos completos: [operação de campanhas](operacao.md) e [recuperação e incidentes](recuperacao-e-incidentes.md). As verificações abaixo são referências rápidas.

### Campanha indisponível

1. Confirme que o usuário é o proprietário SES.
2. Execute `npm run ses:check` no ambiente correto.
3. Verifique identidade, DKIM, production access, cota, configuration set e assinatura SNS.
4. Confira endereço postal, consentimento, links e remetente na revisão.
5. Consulte jobs e feedback antes de qualquer tentativa de reenvio.

### Importação com falha

1. Use CSV UTF-8 com nome e email; tag é opcional.
2. Aceite delimitadores vírgula, ponto e vírgula ou tabulação.
3. Use a referência retornada no cabeçalho/resposta para localizar o log `contact_import`.
4. Os logs registram contagens e motivo, sem nomes ou emails.

### Resultado de envio incerto

1. Não duplique a campanha imediatamente.
2. Correlacione `job.id`, `provider_id` e eventos SNS.
3. Consulte o SES antes de decidir novo envio.
4. Registre a decisão manual; não altere o job para `queued` sem reconciliação.

### Backup

1. Use a API de backup do SQLite; não copie apenas o arquivo principal durante WAL ativo.
2. Execute `PRAGMA integrity_check` no arquivo produzido.
3. Confirme upload privado e retenção.
4. Faça restauração de teste antes de ampliar o uso.

## Caminho de evolução

### Piloto próprio

- Preencher o endereço físico real.
- Validar descadastro com um contato autorizado.
- Definir frequência e público da primeira campanha pequena.
- Medir fila, feedback, disco, backup e custo real.
- Manter campanhas da base desabilitadas até revisão e autorização específicas.

### Plataforma dedicada para terceiros

- Um ambiente, banco, role, backup e remetente por cliente.
- MFA, recuperação de senha, papéis e auditoria.
- Runbooks, monitoramento, atualização e restauração por ambiente.
- Contratos, retenção e responsabilidades LGPD definidos.

### SaaS compartilhado

- PostgreSQL gerenciado com defesa de tenant no banco.
- Worker separado e fila distribuída.
- Configuração de provedor e cota por cliente.
- Billing, limites, medição de uso e controle de abuso.
- Storage, relatórios, logs, eventos e backups isolados por organização.
- Testes de acesso cruzado, carga e recuperação antes de dados reais de terceiros.

## Documentos relacionados

- [Índice documental](README.md) — mapa de guias e registros.
- [Estado consolidado](estado-do-projeto.md) — última evidência por assunto.
- [Desenvolvimento](desenvolvimento.md), [API](api.md) e [governança de dados](governanca-de-dados.md).
- `README.md` na raiz — instalação e visão geral.
- `docs/piloto-rh-cursos.md` — operação do piloto.
- `docs/importacao-e-teste-20261013.md` — correção de CSV e teste proprietário.
- `docs/implantacao-20261013.md` — registro da implantação pública.
- `docs/aws-implantacao.md` — arquitetura e recuperação AWS.
- `docs/orcamento-aws.md` — premissas de custo.
- `docs/PRODUCT-BRIEF.md` — opções comerciais e evolução para SaaS.
- `docs/evidence/aws-deployment-current.json` — snapshot operacional mais recente.
- `docs/evidence/import-test-release-manifest.json` — release publicada e validação.

## Limites deste documento

Esta análise usa o código e as evidências locais disponíveis. Ela não substitui consulta ao estado atual da AWS, observação do host, pentest, revisão jurídica ou medição de carga. Nenhuma alteração de infraestrutura, habilitação de campanha ou envio externo foi executada para produzir esta documentação.
