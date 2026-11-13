# Receptor fechado — rechecagem independente de prazos

- **Data:** 2026-11-05
- **Resultado:** PASS parcial do achado sobre ausência de configuração de prazos, nos cenários examinados. Não é gate da Story 0.2 nem liberação operacional.
- **Escopo:** HTTP em loopback e dados sintéticos. Não houve rede externa, base operacional ou provedor.

## Verificação

O novo `createIntakeServer` exige valores explícitos inteiros positivos para prazos de cabeçalho e corpo; rejeita valores ausentes ou fora dos limites descritos. Usa prazo absoluto de corpo no middleware e configura verificação periódica de cabeçalhos no servidor Node. Prazos exatos sob bloqueio de event loop ou sobrecarga não foram demonstrados.

- `node --test tests/intake-receiver.test.mjs`: **6/6**, exit 0. Os testes incluem corpo lento, aborto, requisição concorrente, cabeçalhos incompletos e entradas sem prazos válidos.
- Em ensaio independente, duas requisições one-click completas sequenciais na mesma conexão keep-alive retornaram `503`; um envio lento de corpo com um byte inicial e mais um byte a cada 25 ms foi encerrado com `408` sob `bodyTimeoutMs=110` ms, sem `2xx` observado.
- Em outra conexão keep-alive, após um GET que retornou `503`, uma segunda requisição com cabeçalhos incompletos recebeu `408` e a conexão foi fechada, com `headersTimeoutMs=120` ms. Os prazos sintéticos são valores de teste, não recomendações operacionais.

## Limites

O receptor ainda retorna `503` para intenções sintaticamente válidas, sem autenticar ou persistir o pedido. A rechecagem não valida proxy e sua configuração, saturação concorrente, falha física, entrega SNS, retry externo, indexação, coordinator, fencing ou ACK durável. O servidor não foi publicado. A definição de limites efetivos no host e o comportamento sob carga continuam pendentes antes do uso real; `503` não comprova recebimento ou repetição.

## Hashes

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/receiver.mjs` | `1f76b6672d00abeb1b3ea0c133dda92d84d61305cf09ff867303d3f3f7ab5ed6` |
| `server/intake/protocol.mjs` | `fa7cab3d00bbbafa29a1d471e2957739ff81f36ca0cc207df0f0493088cad3d8` |
| `server/intake/strict-json.mjs` | `1cc16f05011ea3e30b8dbcb9436efeb21d29d387552ae05f74443b1f4d9e0b6c` |
| `tests/intake-receiver.test.mjs` | `73c980a15700395151391144dd716659073112ee4ad5fe8c70d2114836b4cc0b` |
