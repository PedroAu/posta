# Revisão independente — classificação de erros SNS/SES

**Data:** 05/11/2026  
**Resultado:** CONCERNS — falha de validação contextual reproduzida; a classificação nova não comprova ingresso durável ou recuperação operacional.

## Achado

Com `createStore(':memory:')`, enviei a `recordSesEvent` três payloads sintéticos, cada um com `mail.messageId` e `eventType` respectivamente `Bounce`, `Complaint` e `Delivery`, mas sem o objeto `bounce`, `complaint` ou `delivery` correspondente. Em todos os casos, o resultado foi `{unmatched:true}`; o handler responde HTTP 200 a esse resultado. A alteração pretendia classificar schema inválido como 400, porém o schema atual torna todos esses objetos opcionais e não valida a coerência com o tipo. Isso ocorre após a verificação SNS; não indica que um atacante sem assinatura válida consiga produzir tais efeitos.

A [documentação AWS](https://docs.aws.amazon.com/ses/latest/dg/notification-contents.html) descreve o objeto correspondente ao tipo nas notificações. Recomenda-se validar a ausência do objeto para os três tipos suportados, mantendo tratamento separado para tipos não suportados. Não se recomenda simplesmente exigir lista de destinatários não vazia: [a AWS informa que provedores podem ocultar a identidade do destinatário](https://docs.aws.amazon.com/ses/latest/dg/troubleshoot-notifications.html). A política para eventos legítimos sem correspondência deve ser definida e testada; um `unmatched` não demonstra que supressão foi aplicada.

## Verificações e limites

`node --test tests/ses-events.test.mjs tests/platform.test.mjs`: **40/40, exit 0**. Os testes existentes exercitam assinaturas RSA v1/v2, URLs de certificado não confiáveis, falha sintética do verificador, JSON inválido e falhas sintéticas de armazenamento. A inspeção confirma allowlist de host/caminho de certificado, proibição de redirect, timeout e limite de tamanho, além de ausência de acesso à `SubscribeURL` no handler de confirmação. Estes testes não provam DNS/TLS operacional, política efetiva de retry do SNS, preservação durante manutenção, rejeição de todos os formatos maliciosos ou entrega externa.

Não foram usados dados operacionais ou serviços externos para o ensaio. URLs AWS acima foram consultadas somente para a semântica dos eventos.

## Hashes SHA-256 dos arquivos revisados

| Arquivo | SHA-256 |
| --- | --- |
| `server/ses-events.mjs` | `a3e67fc2bf35e236b49b4f27739e63c48f29e0e731f5a31f6359a656029c33d8` |
| `server/app.mjs` | `63e211465f477ab1312b730d184cd6b943fc59446090f687e838649467c9902e` |
| `tests/ses-events.test.mjs` | `9e9e5f0efd87d80372393833b4c3b9fd47e4be1c2ce164b31d92bcf6e7828be6` |
| `tests/platform.test.mjs` | `7330c5e723959960df4a78fb06dfe930df6022ebb94369c1870094ee972d68bc` |
