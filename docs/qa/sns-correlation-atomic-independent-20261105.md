# Revisão independente — correlação e efeitos SNS/SES

**Data:** 05/11/2026  
**Resultado:** FAIL parcial — identidade idempotente não vincula conteúdo. Não representa teste de produção.

## Achado: mesma identidade com conteúdo divergente

Em SQLite `:memory:`, criei dois jobs SES sintéticos com o mesmo `provider_id` e emails diferentes. Uma notificação `Complaint` de `MessageId` SNS `same` para o primeiro destinatário retornou `{duplicate:false,processed:1}`. Outra com o mesmo `MessageId`, mesmo `provider_id` e mesmo tipo, mas com o segundo destinatário, retornou `{duplicate:true,processed:1}` e acrescentou feedback e supressão ao segundo job. Resultado final: um marcador, dois feedbacks e duas supressões. A autenticação SNS permanece obrigatória no handler; este ensaio não prova falsificação de eventos SNS nem impacto em produção.

A checagem de marcador existente compara apenas `provider_id` e `type`, enquanto reaplica efeitos para os destinatários do payload recebido. Portanto não detecta alteração de destinatários nem de detalhes relevantes como tipo de bounce. Recomenda-se identidade `TopicArn + MessageId` e vínculo de digest autenticado e versionado ao conteúdo relevante; duplicata com digest divergente deve falhar fechada, sem alterar efeitos. Marcadores legados não armazenam digest: não se deve presumir que o conteúdo do próximo retry corresponda ao evento histórico nem preenchê-lo silenciosamente; permanecer incerto/reconciliar por fonte confiável ou política explicitamente aprovada, sem sucesso ou reprocessamento automático. Alterações de schema devem seguir migration validada e preservar dados.

## Outras verificações

- 42/42 testes dirigidos (`node --test tests/ses-events.test.mjs tests/platform.test.mjs`) passaram, inclusive ausência de correlação, destinatários parcialmente desconhecidos e correspondência entre tenants em cenários sintéticos.
- Em teste independente, trigger sintético impediu a segunda supressão de reclamação com dois destinatários; a exceção reverteu os três conjuntos: zero marcadores, zero feedbacks e zero supressões. Isso demonstra atomicidade apenas no caminho de falha reproduzido, não durabilidade física ou concorrência em host operacional.
- O retorno retry/503 para evento desconhecido não o persiste, não assegura repetição do provedor e não constitui reconciliação ou política de retenção.
- Não foram executados testes adversariais exaustivos de múltiplos processos, retenção, schema adulterado ou restaurado. Sem dados de produção nem rede.

## SHA-256

| Arquivo | Hash |
| --- | --- |
| `server/ses-events.mjs` | `5c5994d098127526caed8a2831529574f1c83787fbd262b9e9edbce900779f7d` |
| `server/app.mjs` | `63e211465f477ab1312b730d184cd6b943fc59446090f687e838649467c9902e` |
| `tests/ses-events.test.mjs` | `75c3d8d94b14ed8579ead6766810b17e1fa96d1f2917dd696cd980e12bb727ff` |
| `tests/platform.test.mjs` | `7b261c09ed34f6f9bb0d36d7962d9ac1874e5a9ab3f69555b0ed079cf99685bb` |
