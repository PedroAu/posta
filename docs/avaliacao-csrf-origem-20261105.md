# Avaliação de CSRF para mutações sem Origin — 05/11/2026

## Evidência e limite

O middleware de `server/app-core.mjs` rejeita uma origem incompatível quando o cabeçalho `Origin` existe, mas não exige esse cabeçalho. Em ensaio HTTP local com `createApp`, banco `:memory:`, usuário sintético e envios desativados, uma sessão criada por cadastro recebeu `403` em `POST /api/auth/logout` com `Origin: http://evil.invalid` e `200` sem `Origin`. O teste estabelece a diferença de tratamento; não demonstra que um navegador moderno possa ser induzido a enviar uma sessão SameSite Strict sem Origin, nem estabelece exploração em produção.

A interface usa `fetch` em `src/api.ts` e `src/ScheduleIntentPanel.tsx`. O CLI `scripts/campaign-approval-cli.mjs` informa explicitamente a origem em suas requisições. Há, entretanto, clientes HTTP exercitados pelo projeto que não enviam `Origin`: por exemplo, o helper `tests/helpers/queue-fixture.mjs` e o cliente em `tests/campaign-approval-api.test.mjs`. Rejeitar imediatamente a ausência de `Origin` nessas rotas altera o contrato usado por esses clientes. A existência de outros clientes externos não foi verificada.

## Alternativa proposta

Definir e migrar um contrato explícito para chamadas autenticadas: rejeitar métodos que alterem estado sem origem permitida ou prova CSRF de sessão, incluindo logout; não considerar um Origin ausente como equivalente a uma origem confiável. Uma alternativa para clientes sem Origin é um token CSRF imprevisível vinculado à sessão, obtido por endpoint autenticado e enviado em cabeçalho próprio; um cabeçalho estático pode reforçar a proteção contra formulários simples sob a política CORS atual, mas não é um token de sessão e exige uma análise de CORS distinta. Continuar rejeitando origens incompatíveis mesmo quando haja token. Avaliar login e registro separadamente para evitar login CSRF.

Antes de ativar a exigência, atualizar e testar todos os clientes conhecidos e inventariar integrações externas. Cobrir origem permitida, origem ausente, origem cruzada, token inválido, revogação de sessão e fluxos com navegador; confirmar que rotas públicas de descadastro e webhooks mantêm seus próprios protocolos, sem cookie ou CSRF de sessão. Não abrir o guard de produção nem habilitar envios como parte dessa alteração. Nenhuma alteração de execução foi feita nesta avaliação.
