# Agenda no domínio supervisionado — 02/12/2026

O recorte conecta criação, consulta, cancelamento e encerramento de operações de intenção à aplicação operacional. As URLs permanecem `/api/campaigns/:campaign/schedule-operations/:operationId`, com POST, GET e POST `/close`. A CLI `scripts/schedule-operation-cli.mjs` recebe comando, origem, campanha e UUID como argumentos, e `{session, request}` por stdin; `inspect` precisa somente da sessão. O UUID deve ser preservado após resposta incerta. Nenhum caminho deste recorte chama provedor.

## Caminho e integridade

A aplicação sem banco envia ao FD7 um pedido de domínio. O coordenador captura a estrutura, deriva tenant/ator de uma sessão vigente e do proprietário pinado, observa a cabeça remota e reautoriza após cada espera. Uma decisão privada seleciona o único conjunto de statements permitido para `schedule-operation`. Sob FD6, reserva/observação remota antecedem a transação; intenção/cancelamento, auditoria, resposta terminal e journal são gravados juntos. A confirmação remota antecede a resposta HTTP.

Os wrappers legados continuam usando as mesmas engines extraídas. O bundle restrito usa parser estático de campanha em vez de importar Zod. A paridade inclui Unicode por codepoints. O texto de regex usa escapes equivalentes para o lexer restrito do empacotador; nenhuma regra do empacotador foi afrouxada. Inputs HTTP/FD7 inválidos retornam 400; não são confundidos com resultado operacional incerto nem encerram o canal.

## Verificações

A [revisão independente](schedule-extraction-independent-20261202.md) registra os dois achados corrigidos e 23 + 1 testes próprios.

- 59 testes dirigidos passaram: engines legadas, paridade estática, main/consent, HTTP de agenda, UUID, cancelamento/close/rejeição, recuperação e testes independentes QA.
- CLI de inspeção percorreu o HTTP normal e FD7 no teste main.
- Confirmação perdida foi reconciliada sob nova sessão de recuperação; reabertura e mesma UUID conservaram uma intenção, uma auditoria de criação, um journal e uma reserva.
- Diagnóstico SES em cache é recusado quando checkedAt está no futuro ou idade chega aos 60 segundos. Clientes SDK do teste são sintéticos; nenhuma consulta AWS ocorreu.
- Empacotamento restrito passou 19 testes após a integração.
- Lint: zero erros, cinco informações; typecheck passou. Suíte completa: 1761 testes, 1743 PASS, 18 skips, zero falhas (95 s). Build passou. Hashes exatos em `operational-schedule-domain-20261202-hashes.json`.

## Limites do recorte

Estes testes Node usam transportes de fixture que preservam o protocolo, não constituem prova de host Linux/isolamento. O helper `tests/helpers/operational-schedule-seed.mjs` provisiona uma base sintética antes do genesis para ensaio separado de processos reais. Não se deve confundir a prova de recuperação V5 do consentimento com a execução automática de agenda.

O scheduler automático não foi entregue neste recorte. A revisão arquitetural identificou que o checkpoint V1 percorre toda a base dentro da transação e cede o event loop, impedindo afirmar AC9 por somente dividir os destinatários em lotes. A evolução exige checkpoint incremental versionado, gateway de escrita completo e transição autenticada de V1, além de staging privado/visibilidade por marcador e revalidação de consentimento, revisão e janela. Diagnóstico SES autenticado FD8 e relógio do supervisor Linux são trabalhos paralelos; uma amostra positiva sintética não comprova prontidão SES ou sincronização do host. A Story 1.2 permanece Draft; envio, produção e goal permanecem abertos.
