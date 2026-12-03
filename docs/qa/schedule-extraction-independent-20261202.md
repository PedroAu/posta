# QA independente — extração e ingresso de agendamento

Data: 2026-12-02. Escopo: paridade dos motores extraídos e preservação do canal perante entrada inválida. Nenhuma alteração de produção foi feita por QA.

## Resultado

- 23/23 testes dirigidos passaram: extração independente, paridade estática, relógio do diagnóstico, intenções e contrato de aprovação. Log: `/tmp/posta-qa-schedule-parity-final.log`.
- 1/1 regressão HTTP/canal passou após correção: payload malformado recebe 400 e uma requisição posterior ainda alcança o handler. Usa aplicação HTTP e codec reais com handler de autenticação simulado; não comprova autenticação operacional ou peer Linux.
- A revisão encontrou divergência de contagem Unicode no parser sem Zod; o desenvolvimento corrigiu para contar pontos de código. As contraprovas cobrem limites de todos os campos textuais, aprovação invalidada, offsets, UUID, cancelamento auditado uma vez e tombstone após expiração.
- A revisão encontrou caminho em que erro estrutural não classificado poderia virar 503 e encerrar o canal antes da autenticação. O desenvolvimento adicionou validação HTTP e classificação 400 no parser; a regressão acima confirma a preservação do canal.

## Limites

Não constitui aceite da Story 1.2, da agenda automática ou de envios reais. FD8/relógio, materialização incremental, publicação atômica, concorrência, recuperação e baseline AC9 ainda precisam da composição final e revisão independente. Gates completos serão associados aos bytes finais pelo orquestrador; este recorte executou somente testes dirigidos.

## SHA-256 do recorte

```text
48ac464e19c9943cc3feca999ba3880460ed08c2bdddd36d259252b15b36e8a8  server/campaign-content-contract.mjs
eea77c83abffbf5e364966d41b5e8118d60e60081ab02365139b146d9dbb2642  server/campaign-schedule-intents-engine.mjs
0faad9c5f639bd12b33e9f0e9a957edc0f7b242bff9e4461ea80b5ed6927a5af  server/campaign-approvals-engine.mjs
11ee3ca120966250ad94594ed51653aa7c37b66f010c4acf006c2575afc05707  server/operational-application.mjs
ee5ebabb685c8ac9b5f59ab085d3b4fbfa13476d1c2890ef3a1cb65703d92ce9  server/intake/operational-schedule-domain.mjs
6b45e436c41c3cabe7cbc66d912186ce92ab15c7a727aea4399431742e70d7fb  tests/qa-schedule-extraction-parity.test.mjs
d02f4d0e87705d91223707aad95a7d803fef9769d16ee005d858bce76a4c0d6e  tests/qa-schedule-invalid-input.test.mjs
```
