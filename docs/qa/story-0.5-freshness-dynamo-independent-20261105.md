# Revisão independente — construtores DynamoDB de frescor

**Data:** 05/11/2026  
**Resultado:** FAIL parcial por exaustão u64; revisão estática e ensaios offline. Não é gate da Story 0.5 nem comprovação operacional.

## Achado: reserva pode criar estado impossível de confirmar ou inspecionar

Com `expectedVersion` igual a `18446744073709551614` (máximo u64 menos um), `buildFreshnessReservation` aceita a entrada e constrói atualização para a versão máxima `18446744073709551615`. A mesma entrada em `buildFreshnessConfirmation` lança `authority version exhausted`, pois a confirmação requer mais um incremento; `inspectFreshnessSnapshot` também lança `invalid authority request` antes de classificar a fotografia. Assim, se a reserva fosse efetivada, essa implementação não ofereceria conclusão nem classificação segura do estado reservado por esse caminho. `buildFreshnessSnapshot` ainda constrói a leitura. A reprodução foi feita offline chamando as funções exportadas, sem DynamoDB; não houve escrita em serviço externo.

Recomenda-se rejeitar a reserva antes de qualquer escrita quando as duas versões para reserva e confirmação não estiverem disponíveis, definir separadamente a fronteira válida para tombstone, e manter a leitura/classificação pessimista disponível para uma reserva pré-existente na fronteira. Testar `max-2`, `max-1`, `max`, tombstone, resposta perdida e snapshots. Nenhum registro deve ser convertido em limpo ou autorizado por essa correção.

## O que foi examinado e limites

- `node --test tests/intake-freshness-dynamo-protocol.test.mjs`: **7/7**, exit 0; o interpretador é sintético e não implementa toda a semântica do DynamoDB.
- Os objetos gerados usam duas ações em itens distintos e aliases para `state` e `position`; a documentação AWS descreve [transações de escrita atômicas e proibição de duas ações no mesmo item](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_TransactWriteItems.html), [leitura transacional atômica](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_TransactGetItems.html) e [palavras reservadas e aliases](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/ReservedWords.html). A leitura não constitui lock nem impede escrita tardia, conforme ADR-018.
- Não foi feito ensaio com DynamoDB, SDK, credenciais ou rede para a conta. Esta revisão não prova que expressões sejam aceitas pelo serviço, identidade da tabela, IAM, contenção de processos, tempo de resposta, durabilidade, comportamento sob falha de rede ou custos. Não há cliente, integração, ACK ou fencing operacional neste módulo.
- A sequência construída pode oferecer base para confirmação e tombstone; o gerenciamento de timeout, reexecução, ledger durável, âncora externa, prova de nonce e reconciliação depende de componentes ausentes e não foi validado aqui.

## Hashes dos bytes revisados

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/freshness-dynamo-protocol.mjs` | `4830bcf28f11ce219f59aa1a91b1a88e2fbf6a2c3c78be8923bdb801d7739402` |
| `tests/intake-freshness-dynamo-protocol.test.mjs` | `7749ac2d829208187c1f0a909e79746afaa68f20800c2d5977000c5183a3e721` |
