# Rechecagem independente — objetos de eventos SES

**Data:** 05/11/2026  
**Resultado:** PASS parcial para o achado de objeto obrigatório; não é gate de ingresso durável ou operação.

O ensaio independente em SQLite `:memory:` confirmou que `Bounce`, `Complaint` e `Delivery` sem seus respectivos objetos produzem `InvalidSesEventError`; o handler testado traduz para HTTP 400. Quando os objetos estão presentes mas não há destinatário identificável, os três exemplos testados retornam `{unmatched:true}` sem efeito de supressão. O teste HTTP inclui complaint com endereço omitido e recebe 200. Essa última resposta é o comportamento atual, não demonstra que a reclamação foi aplicada nem resolve a política de retenção/reconciliação de eventos não correlacionáveis.

`node --test tests/ses-events.test.mjs tests/platform.test.mjs`: **41/41, exit 0**, incluindo os testes existentes de assinatura, URL e classificação de indisponibilidade. Este parecer cobre as entradas reproduzidas e não demonstra segurança exaustiva, disponibilidade SNS, armazenamento independente durante manutenção ou entrega. Nenhuma conexão de rede ou dado operacional foi usado nesta rechecagem.

## SHA-256

| Arquivo | Hash |
| --- | --- |
| `server/ses-events.mjs` | `03d40733941da4de304b2636b82f60eea6c812c2d56d3350ff9c526d8cb4a0ce` |
| `server/app.mjs` | `63e211465f477ab1312b730d184cd6b943fc59446090f687e838649467c9902e` |
| `tests/ses-events.test.mjs` | `5d3f1e7d929a8977b13b80eb37fd4f1b4b3705f3dfb0c36e6b862f6d0d2fe9b9` |
| `tests/platform.test.mjs` | `a2d486dc8bd59e256623f1e547a9981a1c782847a45557c8783e9c7cf73696ec` |
