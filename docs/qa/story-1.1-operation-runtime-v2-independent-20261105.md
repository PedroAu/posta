# Story 1.1 — Revisão independente da composição V2

- **Data:** 2026-11-05.
- **Resultado:** PASS parcial para os cenários exercitados; não é gate da story nem autorização de operação.
- **Escopo:** código local e fixtures SQLite temporárias, HTTP loopback e autoridade/guarda/adaptador sintéticos. Nenhum provedor, servidor ou dado operacional foi acessado.

## Resultados

`node --test tests/maintenance-v2.test.mjs` passou **42/42**, incluindo cinco cenários da composição: worker aceito, resultado incerto, perda da guarda durante chamada, ciclo HTTP normal e desconexão com trabalho em voo. Os testes também cobrem identidade e expiração da sessão, supressão após claim, tentativa `prepared`, callbacks atrasados e abortos de socket. Esses casos não demonstram exclusão real ou qualquer chamada externa.

Criei `tests/operation-runtime-v2-independent.test.mjs` com um cenário adicional: dois workers iniciam concorrentemente, uma guarda sintética serializa suas seções, a chamada do primeiro termina com resultado incerto e o segundo é bloqueado antes de chamar o adaptador. O teste passou **1/1**, com um único envio sintético, uma tentativa `uncertain` e ambos os leases de worker encerrados. `npx biome lint tests/operation-runtime-v2-independent.test.mjs` passou. A guarda dessa fixture é cooperante no mesmo processo e não demonstra exclusão entre processos.

Não identifiquei novo bypass reproduzível nos cenários acima. A composição não está conectada ao bootstrap, aplicativo ou worker de produção; identidade do host, `verifySendFence` e `withSendFence` são dependências confiáveis, e um verificador que informe posse incorretamente invalida as conclusões. A permanência da exclusão durante a janela entre verificação e commit ou início de SES não foi demonstrada. A API HTTP interna depende de o handler aguardar o trabalho retornado; uso inadequado não foi validado como contrato público. Não há comprovação de durabilidade física, reconciliação de eventos não recebidos, disponibilidade nem segurança operacional.

## Arquivos revisados — SHA-256

| Arquivo | SHA-256 |
| --- | --- |
| `server/operation-runtime-v2.mjs` | `c1db6384165d58057919bdabde96b0f2ce3ad06515a8a55a745f7e7d0e7c20b1` |
| `server/maintenance-v2.mjs` | `4ddbf86f5fde87931b81bfc73d9ae6efa7deaf48e0a7d7be5375cffe8fb41a64` |
| `server/send-v2-flow.mjs` | `e75a48f547066d4b7605f9634e118ae8837fd99f2e7178d5ae65ef453d162d1e` |
| `tests/maintenance-v2.test.mjs` | `46ee1613557208ff655e427e7ccea4c3b0a4369a0c37ed3b9005b664baf93234` |
| `tests/operation-runtime-v2-independent.test.mjs` | `c626cee76ef5fb50611e103f4982f546612ec45e3ab8220f608eb47e952fb8a3` |

Os testes adicionais não encerram a Story 1.1 nem autorizam deploy ou envio.
