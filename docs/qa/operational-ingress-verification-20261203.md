# Ingresso fechado: consulta pública e verificação no coordenador — 03/12/2026

O GET `/u/:token` da aplicação normal usa FD7 para consultar snapshot main autenticado, sem emitir dados do contato e sem mutação. O coordenador revalida head e sessão FD6 depois de `observeHead`; revogação produz indisponibilidade. POST manual e one-click da aplicação validam o contrato existente e permanecem503.

A factory `createOperationalClosedIntakeServer` encaminha os POSTs ao canal dedicado FD32 por capability original: token UTF-8 após validação manual/RFC8058, SNS com bytes originais e limite2MiB. O handler fixo `processOperationalIngressStagingClosed` consome somente stage original, consulta main/FD6 ou verifica RSA; finaliza sempre503/ACKfalse. Não há nova migration. O codec é propriedade da infra; seu hash aqui identifica a dependência exercitada.

A extração `sns-verifier-core` preserva a API legada de `ses-events` e a identidade da exceção. Core exige transporte explícito; nenhum fetch implícito no coordenador. `sns-notification-verifier` faz parsing estrito, snapshot dos campos assinados antes de await, limita Message262144bytes, exige capability original e invalida conclusão após close. SubscriptionConfirmation permanece indisponível e nenhuma URL de confirmação é visitada. PEM recebido do HTTP não é usado como origem confiável.

## Evidência executada

- 9/9 Node22: receiver existente e GET normal com FD7, POSTs503 e revogação FD6 duranteobserveHead (`log-1`).
- 52/52 Node22: SNS novo, SES legado, receiver e replay SNS existente (`log-2`). O comando incluiu nome inexistente `intake-coordinator.test.mjs`, ignorado pelo Node; esta contagem não inclui esse arquivo.
- 64/64 Node22: `intake-coordinator-core`, `intake-async-coordinator` e GET/main (`log-3`).
- Linux Node22, socketpair real, HTTP real, main V3 e RSA sintético real:6casos, manual/oneclick/SNS, JSONduplicado, tokenUTF8inválido e revogação durantecertificado;0novasreservas, semACK (`log-4`). Os certificados são gerados localmente; o transporte de certificado é sintético e não prova TLSprodutivo.
- `npm run lint` exit0 (2warnings preexistentes no teste de política spool,6infos), `npm run typecheck` exit0 (`logs5–6`).
- Pacotes coordenador/aplicação25/25 no host, exit0 (`log-7`). Tentativa inicial no container falhou por esbuildMach-O do volume, não foi PASS (`log-8`). Os pacotes testam o entry atual: novo handler fechado ainda não está conectado ao entry produtivo.

Todos os handles foram coletados até terminal. Não houve AWS, envio, ACK ou implantação. `npm test` integral aguarda freeze coordenado pelo agente principal; não declarar suíte integral passada neste marco.

## Pendências operacionais

- Supervisor/peer e policy FD32, release receiver e proxy fixo: POST `/webhooks/ses`, POST `/u/:token` e `/u/:token/one-click` para receiver; GET `/u/:token` para app. Não entregar FD32 ao app.
- Helper TLS autenticado por FD privado supervisionado, sem credenciais AWS, URLregional fixa, CA/hostname, semredirect,5s/20kB; cache inválido ao perder sessão/policy.
- Persistência SPOOL com autoridade própria, replay main, barreira global ingress/replay/send e recuperação causal antes de qualquer2xx/ACK. A verificação deste marco não é capacidade de persistência.
- QA independente, integração ao entry normal e aceite operacional continuam pendentes. O incremento não conclui o goal nem AC9.
