# Rechecagem independente — receptor e coordenador experimentais

- **Data:** 2026-11-05
- **Resultado:** PASS parcial para os cenários examinados do [achado anterior](story-0.2-coordinator-http-independent-20261105.md). Não é gate da story nem liberação operacional.
- **Escopo:** HTTP em loopback, dados sintéticos, SQLite temporário e dependências controladas. Nenhum dado operacional, serviço externo, deploy ou envio utilizado.

## Validação manual

Um POST sintético compatível com o formulário existente — corpo vazio e `application/x-www-form-urlencoded` — chamou o coordenador uma vez e recebeu 503, sem confirmar aceite. As reproduções adicionais com JSON e conteúdo inesperado, corpo `foo=bar` em formulário e tipo `text/plain` foram recusadas com 400 sem chamadas adicionais ao coordenador; corpo acima de 16 KiB retornou 413. A resposta não refletiu o token. O experimento usou HTTP real em loopback, não um navegador nem o formulário publicado; o GET do receptor experimental permanece 503.

## SNS e limites

Com coordenador sintético, `InvalidSnsMessageError` retornou 403, erro genérico retornou 503 e conclusão sem erro retornou 503; nenhuma resposta expôs a mensagem sensível do erro. Os testes existentes também cobrem assinatura RSA v1/v2 em fixture, corpo SNS com nomes duplicados e confirmação SNS mantida em 503 sem acessar sua URL. A confirmação administrativa, tratamento completo de tipos e replay SNS continuam pendentes; um 503 não demonstra persistência nem repetição pelo cliente.

Os testes dirigidos incluem tempo limite para corpo lento, cabeçalhos incompletos, aborto e concorrência; não demonstram o proxy, temporização física sob carga ou host real. Nenhum ensaio prova que requisição desconectada antes da resposta não possa completar persistência: resultado de envio ou resposta perdida deve continuar tratado como incerto. O coordenador e a factory experimental continuam com dependências confiáveis injetáveis e não demonstram índice, authority, fencing, checkpoint, cobertura de fontes ou ACK durável. A revisão é limitada aos casos exercitados.

## Testes e proveniência

`node --test tests/intake-coordinator-core.test.mjs tests/intake-receiver.test.mjs tests/intake-spool-store.test.mjs tests/intake-replay.test.mjs` retornou **61/61, exit 0**, sem skips. Um ensaio adicional em loopback verificou manual válido e inválido, segredo na resposta, classificação SNS e limite de tamanho.

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/coordinator-core.mjs` | `7f229e99127be4cc675413d69e07b33aedf1aa5be326282545c623ed00920d1b` |
| `server/intake/receiver.mjs` | `de1d88bff365db502bdbe6a1e6caccd978c322729ea4ae36353c7a80811b774d` |
| `server/intake/protocol.mjs` | `05d46746973cc435523efc8a605f3ce454226e753210e8c25c50941802d8df33` |
| `tests/intake-coordinator-core.test.mjs` | `7dd7502cb2dc02ee2c85682f7f5b231b3ceea79eb26ba432471c358cdfa4ea83` |
| `tests/intake-receiver.test.mjs` | `73c980a15700395151391144dd716659073112ee4ad5fe8c70d2114836b4cc0b` |
