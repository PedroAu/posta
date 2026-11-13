# Story 0.5 — Revisão independente do cliente candidato DynamoDB

- **Data:** 2026-11-05
- **Resultado:** FAIL parcial para fechamento e configuração de tentativas. Não é gate operacional.
- **Escopo:** cliente SDK e adaptador locais, credenciais fictícias e `requestHandler` sintético sem rede. Nenhuma conta AWS, infraestrutura, segredo ou dado operacional foi usado.

## HIGH — Escrita iniciada após `close()`

Em `transition`, após aguardar `verifyRetries`, o adaptador chama `dispatch` sem verificar se `close()` foi executado durante essa espera. Reproduzi com `maxAttempts()` pendente: comecei `reserve`, chamei `close()`, resolvi a configuração com `1` e observei uma chamada `client.send` posterior ao fechamento. O retorno foi `transport: UNKNOWN`, `remoteState: UNCERTAIN`, `clean:false` e `ack:false`. Não houve confirmação falsa; contudo, uma escrita remota ainda poderia ser iniciada depois do fechamento.

Revalidar o estado após cada espera e imediatamente no callback que invoca `client.send`, abortar o controlador ativo ao fechar e recusar envio ainda não iniciado. Testar fechamento antes/depois da resolução de configuração, no intervalo antes do `send`, com requisição já iniciada e com resposta tardia. **Abortar uma chamada já iniciada não comprova cancelamento remoto:** o resultado permanece incerto e deve ser reconciliado.

## HIGH — Pré-checagem não fixa política real de retry do SDK

Com `DynamoDBClient` oficial, configurei um provider `maxAttempts` que devolve `1` na consulta feita pelo adaptador e `2` nas consultas subsequentes do SDK; o `requestHandler` puramente local devolveu `500` e depois `200`. O SDK executou **duas tentativas**, e o adaptador retornou `RESPONSE_RECEIVED` com `remoteState: UNCERTAIN`, `ack:false` e `clean:false`. Nenhum socket foi aberto. Assim, consultar `client.config.maxAttempts()` uma vez não obriga o cliente a utilizar essa política quando executa o comando. O cenário exige cliente interno cuja configuração mude entre consultas; não demonstra comprometimento da AWS ou acesso externo.

A composição confiável precisa construir e controlar a política do cliente de forma imutável, e não apenas verificar o retorno de um provider uma vez. Testar com o SDK real e handler fake, incluindo provider mutável, middleware/retry strategy e resposta 500; nenhum mock deve ser selecionável pela configuração operacional. O `ClientRequestToken` tem janela limitada e não substitui ledger/CAS; ver [TransactWriteItems da AWS](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_TransactWriteItems.html).

## Limites e verificações

- `node --test tests/intake-freshness-dynamo-client.test.mjs tests/intake-freshness-dynamo-protocol.test.mjs`: **14/14**, exit 0. Os casos acima foram reproduções adicionais independentes fora da suíte existente.
- A observação `TransactGetItems` é apenas fotografia, não lock; o contrato mantém `clean:false` e `ack:false`. Resposta perdida e timeout seguem incertos.
- A sintaxe e aliases foram examinados estaticamente; o [catálogo oficial de palavras reservadas DynamoDB](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/ReservedWords.html) foi consultado. Não houve execução contra DynamoDB, inspeção de IAM, prova de autoridade independente ou fencing do SQLite/SES.
- Cliente/identidade são injetados por composição confiável: um fake malicioso pode mentir e não pode constituir autoridade. O adaptador não está conectado a rotas, spool ou worker.

## Hashes SHA-256 dos bytes revisados

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/freshness-dynamo-client.mjs` | `678a0d1b3d572e47fdb50e2b8bbdb8b7b489335962a7ee922a4abe2ee1b68d1c` |
| `server/intake/freshness-dynamo-protocol.mjs` | `92e3398e9dbb07e48f7ef8136a65044012fb520984e41e2efa79fe78b0e08a13` |
| `tests/intake-freshness-dynamo-client.test.mjs` | `641dbe180b23587e259ae9b3a32eb625ad9c84a978fe30dbba15385140a5ec4e` |
| `tests/intake-freshness-dynamo-protocol.test.mjs` | `aedd847c3c169fdc02ceeee92fb3abffead1df13e71d809f965bb5c5a8f67e88` |
