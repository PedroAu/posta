# QA independente — fluxo atual do painel proprietário

- **Data:** 2026-11-05
- **Resultado:** 9/9 testes E2E existentes passaram; fluxo de aprovação persistida pelo painel **não implementado**.
- **Ambiente:** API e Vite em loopback, SQLite exclusivo em diretório temporário, dados de demonstração e endereços sintéticos, `EMAIL_PROVIDER=smtp`, `SEND_ENABLED=false` e `TEST_SEND_ENABLED=false`. Processos de teste encerrados após execução. Não houve uso da base operacional, chamada externa ao provedor, alteração de gates ou envio.

## Evidência

`POSTA_E2E_EVIDENCE_DIR=/tmp/posta-ui-qa.L96cuLP7/evidence npx playwright test --output=/tmp/posta-ui-qa.L96cuLP7/results`: **9/9 passaram**, exit 0. Os testes cobrem criação, edição e simulação de campanha, contatos/CSV/segmentos, login, automação simulada, controles de fila local, viewport mobile, Axe e preservação de conteúdo após erro. Isso não verifica envio real, aprovação persistida, agendamento real, recuperação nem operação no servidor.

## Lacuna funcional

O Composer mostra revisão e confirmação pelo nome para a ação de envio, mas não oferece finalidade, janela de autorização nem criação/inspeção/aprovação da revisão persistida. A busca no código de `src/` não encontrou chamadas aos endpoints de revisões/aprovação, embora esses contratos existam no backend e a fila real dependa de aprovação vinculada. Assim, o operador não consegue completar esse fluxo no painel. Digitar o nome da campanha não substitui a aprovação. A [Story 1.5](../stories/1.5.story.md) mantém esse trabalho em Draft e requer testes próprios; não remover as guardas do backend para contornar a ausência de UI.

## Arquivos revisados

| Arquivo | SHA-256 |
| --- | --- |
| `src/Composer.tsx` | `31d5064117e1a93a4379eba448ad5f54e76d4eeda2e08175598058771d156c82` |
| `src/api.ts` | `8d19214843748cca60e48ea6c6aa652809441bdb3bd58504d81cc60c4653a694` |
| `server/app-core.mjs` | `e08af7b7eb6187b6a339af1ead5f68e5f07f3f5bf2ee688d1479173bd1b6a04e` |
| `tests/e2e/platform.spec.ts` | `d99210664c6d6527e7915a1da3254e794c2693680e0873e2b3bad1f64b8fb6ce` |
| `tests/e2e/queue-and-contacts.spec.ts` | `625ba48140a5d1bd1be41fb1465d17ea1ffaeb6599eb3c4d92452c09a1ceaed1` |
