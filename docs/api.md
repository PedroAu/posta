# Contrato HTTP da Posta

Referência manual do código local em 19/10/2026, incluindo [fila e contatos](implementacao-fila-contatos-20261019.md), [publicados em 19/10](publicacao-fila-contatos-20261019.md): [rotas](../server/app.mjs), [schemas](../server/domain.mjs), [persistência](../server/db.mjs), [provedor](../server/provider.mjs), [eventos](../server/ses-events.mjs) e [tipos do cliente](../src/types.ts). Não há OpenAPI gerada, versionamento de endpoints ou API pública para integrações. A referência descreve contratos; a evidência da release está no registro da publicação. [Índice](README.md).

## Convenções e autenticação

API local em `http://127.0.0.1:4311/api`; frontend local usa proxy Vite. Entradas JSON, salvo indicação. IDs são strings; entidades criadas recebem `id` e `created` ISO. Campos desconhecidos dos objetos Zod são descartados, não tratados como atualizações arbitrárias.

Login/cadastro criam cookie `posta_session`, HttpOnly, SameSite Strict, sete dias e Secure quando `APP_URL` é HTTPS. Não há bearer token ou chave de integração. Rotas privadas derivam tenant da sessão; não aceitam selecionar organização por payload. Recurso de outra organização normalmente retorna 404.

Respostas `/api` têm `Cache-Control: no-store` após o middleware de limite. Limites declarados: 300 requisições/minuto em `/api`, 30/15 minutos nas rotas demo/cadastro/login, por chave padrão do rate limiter (IP). `TRUST_PROXY=1` confia em um proxy; a precisão na cadeia publicada continua pendente de validação. JSON global limitado a 2 MB.

Em mutações, quando `Origin` está presente, deve corresponder a `APP_URL` ou às origens locais permitidas no desenvolvimento. A ausência desse cabeçalho não é rejeitada por essa verificação; não há token CSRF separado.

## Objetos

| Objeto | Campos e limites |
|---|---|
| Usuário público | `id,name,email,tenant,workspace,demo` (boolean) |
| Configurações | `company` 2–100 caracteres após trim; `address` até 300; `senderName` até 100; `senderEmail` e `replyTo` email válido ou string vazia. Todos obrigatórios no PUT; endereço vazio permitido ao salvar, mas bloqueia campanha |
| Contato de entrada | `name` 1–150 após trim; `email` válido, trim e lowercase; `tag` até 80 (padrão vazio); `status` subscribed/unsubscribed (padrão subscribed); `consent` boolean (padrão false); `source` até 200 (padrão Cadastro manual) |
| Contato persistido | Campos acima mais `id,created`; supressão existente força `status=unsubscribed` |
| Bloco | `id` string até 100 e `type` heading/text/button/image/divider, obrigatórios; `content` até 10.000 (padrão vazio), `url` até 2.000 (padrão vazio), `color` hexadecimal de seis dígitos (padrão `#45354d`) |
| Campanha de entrada | `name` 1–160 após trim, obrigatório; `subject,preheader` até 200; `senderName` até 100; `senderEmail,replyTo` email ou vazio; `segment` até 100; esses campos opcionais usam vazio; `blocks` até 80 (padrão []); `scheduledAt` string ou null (padrão null) |
| Campanha persistida | Entrada mais `id,created,status` e, conforme fluxo, `sendMode,sentAt,error,pauseReason,queueRevision,queueUpdatedAt,queueUpdatedBy`; `segment` é o valor da tag, não o ID do segmento |
| Segmento | Entrada `name` 1–100 e `tag` 1–80, ambos trim; saída com `id,created` |
| Modelo | `name` 1–100; `category` até 80 (padrão Meus modelos); `accent` hexadecimal (padrão `#e7daee`); `blocks` 1–80; saída com `id,created` |
| Automação | `name` 1–100 após trim; `trigger` contact_added/tag_added; `tag` até 80, obrigatório; `steps` 1–20 objetos `{type: wait ou email, value: string de 1–200}`; saída com `id,created,status: draft,runs: 0` |

Os defaults permitem salvar campanha incompleta. A revisão/envio faz validação adicional de assunto, conteúdo, links, endereço, público e provedor. `scheduledAt` no schema de rascunho não agenda execução: o endpoint `/schedule` é que valida e agenda.

## Sessão e estado

| Método/rota | Acesso e entrada | Sucesso |
|---|---|---|
| `GET /api/health` | Público | 200 `{ok:true}` |
| `GET /api/session` | Público | 200 `{user: objeto ou null,demoAvailable,registrationAvailable}` |
| `POST /api/auth/demo` | Sem payload; fora de produção e demo permitida | 200 `{ok:true}` e cookie |
| `POST /api/auth/register` | Fora de produção e cadastro permitido; `{name,company,email,password}`; nome/empresa 2–100, senha 12–200 | 201 `{ok:true}` e cookie; cria workspace |
| `POST /api/auth/login` | `{email,password}`; senha até 200 | 200 `{ok:true}` e cookie |
| `POST /api/auth/logout` | Usa cookie se presente; não exige sessão válida | 200 `{ok:true}`; remove sessão/cookie |
| `GET /api/state` | Sessão | 200 com objeto descrito abaixo |
| `PUT /api/settings` | Sessão; objeto completo de configurações | 200 configurações salvas |
| `POST /api/provider/check` | Proprietário SES, sem payload; consulta AWS | 200 estado do provedor; diagnóstico pode conter erro sem HTTP de erro |

`/api/state` retorna `user,settings,provider,contacts,campaigns,templates,segments,automations,deliveryStats,feedbackStats,dailyStats,inbox`. Listas de entidades não têm paginação; `inbox` limita aos 500 jobs mais recentes. Não há `/api/bootstrap` implementado; menções a ele em evidência antiga registram uma consulta histórica, não um contrato vigente.

`deliveryStats`: `{campaign,status,count}[]` de processamento; `feedbackStats`: `{status,count}[]` agregado por feedback; `dailyStats`: `{day,count}[]` de jobs aceitos agrupados pela data de criação, não timestamp de entrega. `inbox`: `id,campaign,email,status,mode,subject,created,error,provider_id,delivery_status`; campos opcionais podem ser null.

`provider` contém `mode,sender,region,identity,ready,canCheck,testEnabled,testReady,testRecipient`. Em SES, `diagnostics` contém `checkedAt,error,checks,account,identity`; account/identity podem ser null. Checks usam `{label,ok}`. O diagnóstico é considerado fresco por menos de 60 segundos. `ready` e `testReady` são distintos e dependem da conta. O detalhamento de account/identity está em [Provider](../src/types.ts); esses campos não constituem autorização de envio.

## Contatos e conteúdo

| Método/rota | Entrada | Sucesso e regras |
|---|---|---|
| `POST /api/contacts` | Contato | 201 contato; inscrito exige consentimento; duplicado retorna 409 |
| `POST /api/contacts/import` | `{csv,consent:true,tag?}`; tag padrão Importados | 200 `{imported,duplicates,errors:[{line,message}],requestId}`; cabeçalho `X-Request-Id` |
| `PATCH /api/contacts/:id` | `{status:"unsubscribed"}` ou `{name,tag,expected:{name,tag}}` | 200 contato; edição só muda nome/tag e exige valores anteriores. Nenhuma reinscrição; campos extras recusados |
| `PATCH /api/contacts/tags` | `{tag,contacts:[{id,expectedTag}]}` | 200 `{updated,tag}`; 1–1.000 IDs únicos do tenant, operação integral, tag até 80 caracteres após trim; vazio remove |
| `DELETE /api/contacts/:id` | Sem payload | 200 `{ok:true}`; suprime e remove contato, preservando histórico |
| `POST /api/segments` | Segmento | 201 segmento |
| `POST /api/templates` | Modelo | 201 modelo |
| `POST /api/campaigns` | Campanha | 201 campanha em draft |
| `PUT /api/campaigns/:id` | Campanha completa | 200 campanha em draft, scheduledAt null; só draft/scheduled podem ser editados |
| `POST /api/campaigns/:id/duplicate` | Sem payload | 201 nova campanha draft com sufixo (cópia) |
| `DELETE /api/:kind/:id` | kind: segments/templates/automations/campaigns | 200 `{ok:true}`; campanhas só draft/scheduled |

Importação: CSV de 1–1.500.000 caracteres, até 15.000 registros, aliases conforme [parser](../server/contact-import.mjs). Erros de estrutura/coluna invalidam a operação; linhas inválidas são reportadas enquanto válidas são inseridas em transação. Duplicados são ignorados, sem atualização. Uma resposta 200 pode ter `imported:0`. Na edição individual, `name` de 1–150 e `tag` até 80 após trim são obrigatórios; `expected.name` e `expected.tag` comparam os valores lidos. Lote compara a tag de cada item. Valores divergentes retornam 409, item ausente/de outro tenant retorna 404; nenhuma alteração parcial é feita no lote. Email, origem, consentimento, status e criação permanecem intactos.

`requestId` é sempre cabeçalho quando a requisição alcança a rota, mas só vem no corpo de sucesso; erros do parser JSON global ocorrem antes disso.

Exemplo sintético de importação (JSON de requisição, não comando de envio):

```json
{"csv":"nome,email,tag\nPessoa Exemplo,pessoa@example.com,Teste","consent":true}
```

Exemplo de resposta parcial:

```json
{"imported":1,"duplicates":0,"errors":[{"line":3,"message":"Email inválido. Confira o endereço nesta linha."}],"requestId":"identificador-da-requisicao"}
```

## Campanhas, caixa e automações

Todas as rotas abaixo exigem sessão e propriedade do recurso. Acesso SES adicional depende da conta configurada.

| Método/rota | Entrada | Sucesso e efeitos |
|---|---|---|
| `GET /api/campaigns/:id/review` | Sem payload | 200 `{checks:[{label,ok}],eligible,ready}`; pode atualizar diagnóstico AWS quando uma opção de envio estiver ativa |
| `GET /api/campaigns/:id/preview` | Sem payload | 200 `{html}`; renderização com nome Pedro, sem envio |
| `POST /api/campaigns/:id/test` | Sem payload | 201 `{id}`; salva prévia local personalizada para usuário, email fictício `previa@teste.local` |
| `POST /api/campaigns/:id/send-test` | `{email,confirmName}` | 201 `{id,status:"accepted",email}`; teste SES ao proprietário, não à base |
| `POST /api/campaigns/:id/simulate` | Sem payload | 200 `{queued,mode:"local"}`; enfileira simulação |
| `POST /api/campaigns/:id/send` | `{confirmName}` igual ao nome da campanha | 200 `{queued,mode:"ses" ou "smtp"}`; transmissão posterior pelo worker |
| `POST /api/campaigns/:id/pause` | `{}` | 200 campanha paused; só queued, repetição em paused é idempotente |
| `POST /api/campaigns/:id/resume` | `{confirmName}` | 200 campanha queued; só paused ou repetição em queued; provedor pronto exigido para fila real; não reinsere jobs |
| `POST /api/campaigns/:id/cancel` | `{confirmName}` | 200 campanha cancelled; só scheduled/queued/paused ou repetição em cancelled; muda somente jobs queued para cancelled |
| `POST /api/campaigns/:id/schedule` | `{date}` ISO com offset, pelo menos um minuto no futuro | 200 campanha scheduled, `sendMode:local`; somente draft |
| `GET /api/inbox/:id` | Sem payload | 200 job completo do tenant, incluindo HTML e token; tratar como informação privada |
| `POST /api/automations` | Automação | 201 automação draft |
| `POST /api/automations/:id/simulate` | Sem payload | 200 `{trace:[{event,detail}]}`; incrementa runs, sem envio |

`send-test` exige email do proprietário com consentimento e sem supressão, rascunho, nome confirmado, provedor pronto para teste e cota. Dispensa endereço postal só no teste técnico. Repetição para o mesmo rascunho/contato/modo retorna 409 mesmo se o resultado anterior falhou; não é promessa de idempotência geral da API.

Envio normal exige todos os checks e `SEND_ENABLED`. Teste exige `TEST_SEND_ENABLED`; não desbloqueia o envio normal. Simulação/agendamento dispensam somente o check de provedor. Uma campanha já processada não pode ser reenfileirada pelo mesmo endpoint. Os novos controles são escopados por tenant e conferem novamente o estado após consultas assíncronas. Retomar não repete falhos/aceitos; uma transmissão já iniciada pode concluir depois de pausa/cancelamento. Filas reais são pausadas ao reiniciar e quando o envio fica indisponível. Jobs processing interrompidos continuam failed, sem reenvio automático. Não há endpoint de retentativa, recuperação de senha, edição de email, expurgo integral ou exportação geral de dados. CSVs de contatos/relatórios são gerados no frontend.

## Descadastro e eventos públicos

| Método/rota | Autorização/entrada | Resposta |
|---|---|---|
| `GET /u/:token` | Token de job smtp/ses/ses-test | HTML 200 com confirmação; não cancela. 404 se inexistente |
| `POST /u/:token` | Mesmo token, formulário | HTML 200; suprime email no tenant e jobs queued. 404 se inexistente |
| `POST /u/:token/one-click` | Form urlencoded `List-Unsubscribe=One-Click` | Texto 200; 400 se campo inválido, 404 se token inexistente |
| `POST /webhooks/ses` | Envelope SNS JSON ou text/plain, assinatura válida, tópico/região autorizados | Formatos abaixo |

Webhook: limite próprio de 300/minuto; text/plain até 256 KB; verifica mensagem serializada de até 262.144 caracteres, além dos limites de parser. Sem tópico configurado retorna 503; mensagem/assinatura inválida pode retornar 400/403. `SubscriptionConfirmation` salva confirmação pendente e retorna 202 `{pendingConfirmation:true}`; não confirma automaticamente a assinatura na AWS.

Notificações Delivery/Bounce/Complaint válidas retornam 200 `{duplicate,processed}`. Tipos ignorados: `{ignored:true}`. Sem correspondência: `{unmatched:true}`; evento que chega antes da persistência da aceitação pode retornar 503 `{retry:true}`. Envelope/corpo inválido no processamento pode retornar 400. Deduplicação por MessageId SNS; correlação por identificador do provedor e email. Severidade do feedback: delivered < bounced < complained. Complaint e bounce Permanent geram supressão.

## Estados e erros

Jobs: `preview,queued,processing,simulated,accepted,failed,suppressed,cancelled`. Feedback separado: `delivered,bounced,complained`. Campanhas: `draft,scheduled,queued,paused,cancelled,simulated,sent,failed,suppressed`. Modos de job: `local,smtp,ses,ses-test`. `failed` pode significar resultado incerto; reinício converte processing em failed e não repete automaticamente.

| HTTP | Significado comum |
|---|---|
| 400 | Validação de campos, CSV, confirmação de nome, revisão incompleta, cota insuficiente ao enfileirar ou formato de data |
| 401 | Sem sessão ou login incorreto |
| 403 | Demo/cadastro proibido, origem inválida, conta/provedor/teste sem permissão ou assinatura SNS inválida |
| 404 | Recurso/token não encontrado ou fora do tenant |
| 409 | Email duplicado, estado incompatível/revisão alterada de campanha, edição conflitante de contato/tag ou teste já solicitado |
| 413 | Limite do corpo da requisição excedido |
| 429 | Rate limiter ou disponibilidade de cota/taxa do teste SES |
| 500 | Erro interno sanitizado |
| 502 | Teste real sem resultado confirmado; reconciliar antes de repetir |
| 503 | Webhook indisponível ou evento que deve ser repetido pelo SNS |

Erros tratados pela aplicação normalmente têm `{error:"mensagem"}`; Zod acrescenta `details:[{field,message}]`. Limites de requisição e rotas públicas podem responder texto/HTML; não assumir JSON em toda falha. Não há código de erro estável independente do texto. Clientes devem verificar HTTP/content-type e não repetir mutações automaticamente após timeout.

```json
{"error":"Revise os campos informados.","details":[{"field":"email","message":"mensagem de validação do schema"}]}
```
