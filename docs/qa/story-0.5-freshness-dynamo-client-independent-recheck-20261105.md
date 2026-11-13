# Story 0.5 — Rechecagem independente do cliente candidato DynamoDB

- **Data:** 2026-11-05
- **Resultado:** PASS parcial para os dois cenários do [parecer anterior](story-0.5-freshness-dynamo-client-independent-20261105.md); não é gate da story nem liberação operacional.
- **Escopo:** SDK DynamoDB real com `requestHandler` sintético, credenciais fictícias e fixtures locais; nenhuma conexão de rede ou acesso AWS.

## Fechamento e resposta tardia

O core agora verifica `closed` e o `AbortSignal` imediatamente antes de chamar `client.send`, e `close()` sinaliza aborto ao controlador ativo. Em teste independente, `reserve()` seguido de `close()` antes do dispatch retornou `UNKNOWN` e não chamou `send`. Quando o handler já estava iniciado, `close()` sinalizou abort; uma resposta sintética tardia HTTP 200 ainda resultou em `UNKNOWN`. O teste demonstra o comportamento da instância examinada, não que a AWS cancele a operação remota ou que ela não tenha confirmado escrita.

## Retry e configuração

A factory de runtime cria o `DynamoDBClient` internamente com estratégia `singleAttemptRetryStrategy` fixada; não aceita `client`, `requestHandler`, `retryStrategy`, `endpoint`, `maxAttempts` ou `credentials` como opções da factory. Em ensaio independente usando o SDK oficial, um provider `maxAttempts` mutável e handler fake que respondeu HTTP 500, a estratégia fixa executou **uma única chamada ao handler**, retornou `UNKNOWN` e bloqueou a próxima escrita da instância. O teste não prova identidade AWS nem impede código privilegiado de importar APIs internas ou modificar o ambiente de execução.

## Testes e limites

- `node --test tests/intake-freshness-dynamo-client.test.mjs tests/intake-freshness-dynamo-protocol.test.mjs`: **16/16**, exit 0, sem skips.
- Ensaios adicionais independentes: bloqueio antes do dispatch, abort durante chamada, resposta tardia, política de tentativa fixa com SDK e seis opções de injeção rejeitadas; sem sockets externos.
- `UNKNOWN`, `remoteState: UNCERTAIN`, `ack:false`, `clean:false` não concedem admissão, saída de manutenção ou envio. O adaptador ainda não comprova credenciais/identidade, continuidade entre instâncias, autoridade externa, fencing, validade dos requests contra serviço AWS real ou exclusão durante commits do SQLite e chamadas SES.
- Em timeout ou fechamento após início, não presumir ausência do efeito remoto. Uma nova instância não constitui reconciliação; o protocolo e a composição futuros devem proteger esse limite.

## Hashes SHA-256 dos bytes revisados

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/freshness-dynamo-client.mjs` | `2b632a252f693da483b0824370df4f8fd2ae9e7491c40214350b52065e66f14b` |
| `server/intake/freshness-dynamo-client-core.mjs` | `9b4e693370c7e1ea78a30bc287af640e859877d5166a8a8acf7322b911ded4ad` |
| `server/intake/freshness-dynamo-protocol.mjs` | `92e3398e9dbb07e48f7ef8136a65044012fb520984e41e2efa79fe78b0e08a13` |
| `tests/intake-freshness-dynamo-client.test.mjs` | `16f0e661e2ad367d02046582f72d2fd57e0320699b9749290744a97315dcc194` |
