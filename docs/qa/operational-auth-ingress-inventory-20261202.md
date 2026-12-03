# Acesso operacional e ingresso: inventário para implementação — 02/12/2026

Recorte preparatório de @dev, solicitado pelo coordenador do goal. Nenhuma rota operacional foi ativada. A arquitetura deve fechar o contrato de emissão/repetição/revogação de sessão antes da integração FD7; preparar esse contrato não substitui implementar as funções faltantes.

## Extração entregue

`server/password-credential.mjs` reúne o formato legado salt:scrypt64, geração e comparação síncrona reutilizadas pelo app-core. Acrescenta verificação assíncrona sem DB para o coordenador futuro. Preserva hashes históricos, salts textuais e hexadecimal maiúsculo. Hash armazenado malformado retorna falso em vez de lançar exceção de tamanho; novos hashes mantêm salt aleatório16bytes e resultado64bytes. Buffers derivados são zerados, mas strings JavaScript não oferecem zeroização garantida.

O resultado booleano não autentica uma transação. Depois do await, o futuro domínio precisa reconferir linha do usuário, credencial vigente, tenant/proprietário, geração, head e fence antes de gravar sessão. A transação SQLite não pode ficar aberta durante scrypt. Nenhuma senha/token pode entrar em logs, auditoria pública ou mensagens de erro.

## Contrato ainda a fechar

ADR-018 exige login/logout/consulta migrados ao proprietário do DB, mas o envelope inicial não define emissão de cookie. O trecho que proíbe refletir sessão em respostas genéricas precisa distinguir o segredo recém-emitido no canal autenticado, destinado exclusivamente ao Set-Cookie, do corpo público HTTP.

Proposta para decisão arquitetural, **ainda não implementada**:

- Leitura de sessão retorna somente publicSessionUser e disponibilidade de demo/cadastro desabilitada; sessões históricas mantêm regra de expiração existente.
- Login verifica senha com scrypt assíncrono fora da transação, revalida a linha antes do commit e usa scope dedicado + journal/autoridade. HTTP preserva origem/CSRF, cookie HttpOnly/SameSite=strict/Secure e duração atual de7dias; não aceitar tenant/ator/prazo enviados pelo cliente.
- UUID estável e resultado persistido mínimo para repetição de login após confirmação/resposta perdida. Definir como recuperar cookie sem reemitir sessão revogada/expirada, sem persistir senha ou permitir consulta pública por UUID. Migration0014 candidata, somente após desenho.
- Logout revoga a sessão de forma durável/idempotente e só limpa cookie após resultado confirmado ou sinalização explícita de indisponibilidade; decidir comportamento com sessão já ausente e retries.
- Rate limit legado30/15min, fila FD7 limitada e verificação de credencial inexistente sem exposição de usuário; definir cobertura contra reinício e escalonamento do KDF, sem criar política numérica nova.

## Pontos concretos de integração

| Função | Implementação existente | Integração necessária |
| --- | --- | --- |
|Sessão|session-identity.mjs; experimental-session-app.mjs|Domínio main delimitado e FD7, leitura autenticada; aplicação sem DB.|
|Login/logout|app-core.mjs; sessions/users/tenants|Novo domínio com decisão privada, executor/scope dedicado, resultado idempotente e revalidação pós-KDF.|
|HTTP/cookie|operational-application.mjs|Rotas /api/session e /api/auth/login,/logout; cookie somente no adapter, sem segredo no JSON público.|
|Main dispatch|operational-main-coordinator-context-engine.mjs e operational-domain-channel.mjs|Captura estrita, serialização com scheduler, resposta segura e recuperação; respeitar limites16KiB/4KiB.|
|Escopo|operational-supervisor-scope.mjs; posta_supervisor_operation_scope.py|Kind normal específico, sempre recusado em recovery; não reutilizar grant de consentimento.|
|Descadastro|intake/receiver.mjs + protocol.mjs + token/reference/spool|GET de confirmação e POST manual/one-click com token autenticado e intenção durável; ACK depende de barreira/autoridade. Hoje503.|
|SES feedback|ses-events.mjs + receptor /webhooks/ses + ingresso/spool|Validação da origem/assinatura, deduplicação e commit antesACK; não confundir /api/webhooks/ses placeholder do bench com rota real.|
|Controles|app-core pause/resume/cancel + published-job-visibility|Portar revisão de fila, confirmação do nome, cota/consentimento e mutações para main privado.|
|Relatório|campaign-report.mjs e queue-reconciliation.mjs|Reads autorizados por tenant/owner e visibilidade publicada, páginas/respostas limitadas sem expor contatos indevidos.|

A aplicação operacional hoje oferece somente consent/schedule. Nenhum503/404 foi contado como funcionalidade concluída. Portar o app legado inteiro com conexão SQLite na aplicação violaria o isolamento definido na ADR-014.

## Inventário de autorização do scheduler entregue a dados

No tick V2 a enumeração due usa índice autenticado; SELECT cru de intenções é somente ramo V1. Há inspeções integrais de journal antes de observeHead, depois do await e dentro/pós-executor. Dados assume otimização desse bloco; não remover fallback dos demais consumidores.

O readBatch compacto usa provas; `baseline` para schema sem compact ainda chama inspeção/approval legado integral. Fora do batch, `stageValidatedScheduleBatch` consulta: header de staging; ausência de materialização; attempt por intenção e por tenant/campaign; ausência de jobs por tenant/campaign/mode; mapping revision/purpose; contact(email/name/status/consent), current epoch e supressão NOCASE por membro. Ao final relê header via inspectScheduleStage. Publish relê header por assertSchedulePublishHeader antes das mutações. São verificações redundantes que ainda influenciam recusa/resultado e precisam integrar a prova completa antes de retirar full readset.

Os helpers compact-start/page/activate executam somente writes após a decisão autenticada, mas os triggers fazem joins, ausência, validação de identidade e CAS. Essa dependência indireta também precisa de cobertura; contadores e sidecars escritos por triggers não são prova de autenticidade por si mesmos.

## Validação e limite

Testes dirigidos de credencial e regressão HTTP legado estão registrados no handoff desta extração. Ela não entrega login operacional e não cria migration0014, novo scope ou cookie por FD7. Arquitetura é o próximo passo imediato; goal continua ativo.
