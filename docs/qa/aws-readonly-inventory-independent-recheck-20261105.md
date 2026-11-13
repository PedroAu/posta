# Rechecagem independente — inventário AWS somente leitura

**Data:** 2026-11-05. **Resultado:** PASS parcial para os achados do [parecer anterior](aws-readonly-inventory-independent-20261105.md); CONCERNS para interpretação da política de filtro SNS. Nenhuma consulta AWS ou operação remota foi realizada.

## Achado — política de filtro vazia ou inválida pode ser exibida como presente

O campo `filter_policy_present` compara a string de `FilterPolicy` apenas a `""` e `"{}"`, sem interpretar o JSON. Com a fixture `{ FilterPolicy: "{ }" }` e os demais atributos completos, `collectPostaAwsInventory` retornou `filter_policy_present: true`, `reason: null`, embora `{ }` seja um objeto JSON vazio. Uma string que não seja JSON também é tratada como filtro presente. Nenhuma alteração AWS foi observada: a reprodução usou somente respostas sintéticas locais.

**Recomendação:** interpretar o valor como JSON, exigir objeto válido conforme o contrato esperado, tratar objeto vazio como ausência de filtros e conteúdo ilegível ou de tipo inesperado como `null` com motivo de resposta incompleta. Testar espaços, chaves efetivas, JSON inválido e valor ausente. O resultado deve continuar sendo inventário e nunca autorização de operação.

## Cenários anteriores reavaliados

- Respostas parciais agora registram `reason: incomplete_response` e identificam os campos nulos. Para `EventDestinations: [{}]`, `matching_enabled_sns` e `event_types` retornam `null`, não `false` e lista vazia.
- A CLI executada em subprocesso com `aws` falso e respostas parciais termina com código 1, sem publicar o ARN sintético; o teste novo exercita nove chamadas, começando por STS. A prova anterior de conta errada, repetida no parecer original, confirmou que nenhuma das oito consultas posteriores é invocada.
- `node --test tests/posta-aws-inventory.test.mjs`: **6/6, exit 0**. A análise estática do allowlist continua identificando apenas comandos AWS de consulta, sem SSM Run Command ou operações de escrita. Timeouts configurados foram inspecionados, não testados contra rede AWS real.

## Hashes examinados

| Arquivo | SHA-256 |
| --- | --- |
| `scripts/posta-aws-inventory.mjs` | `bd27e394bfc17447cba9b4997b5f93fd6ee69cb277bfcf5b727cd04907d477c2` |
| `tests/posta-aws-inventory.test.mjs` | `c742292aea087e242d32c66d50cebc88bed25c11abd9f4da9bcb586f6d4e4b97` |

O parecer não confirma configuração, permissões, estado do servidor, backups ou capacidade de envio; não autoriza uso em produção.
