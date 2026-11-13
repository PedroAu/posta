# QA independente — interpretação do filtro SNS

**Data:** 2026-11-05. **Resultado:** PASS parcial para o achado do [parecer anterior](aws-readonly-inventory-independent-recheck-20261105.md), sem consulta AWS ou validação operacional.

O inventário interpreta a string `FilterPolicy` como JSON: um objeto vazio retorna `filter_policy_present: false`, um objeto com campos retorna `true`, e entrada ausente, vazia, inválida ou com tipo diferente de objeto retorna `null` com `reason: incomplete_response` e identificação do campo incompleto. Não imprime a política no relatório e mantém `production_ready: false`.

## Verificações

- `node --test tests/posta-aws-inventory.test.mjs`: **7/7**, exit 0, incluindo execução da CLI com executável `aws` falso.
- Matriz independente de **14/14** casos sintéticos: objetos vazios com espaços e quebras de linha; objetos com campos e aninhados; strings vazias e só espaços; JSON inválido; arrays; `null`, número e string JSON; ausência e `null` como entrada. Valores e `reason` corresponderam ao contrato no escopo examinado.
- Análise estática confirma que o código examinado mantém as consultas AWS em allowlist somente leitura e nenhuma chamada `ssm send-command`. Testes anteriores verificaram que conta divergente interrompe as chamadas após STS. Não foi comprovado o comportamento do AWS CLI ou do SNS em conta real.

## Hashes examinados

| Arquivo | SHA-256 |
| --- | --- |
| `scripts/posta-aws-inventory.mjs` | `fc0c9a67d7fa3964dddf88cd409a41b082b00b7e5cc8fae6efcc46448da46a42` |
| `tests/posta-aws-inventory.test.mjs` | `04bc67798a9e8ed2a108a6c0bc52fbb778af9e205e52e39e445d53a57344c186` |

Este resultado não comprova estado, permissão, isolamento ou prontidão do servidor e não autoriza implantação ou envio. A avaliação examina presença de campos no objeto e não valida toda a semântica de filtros SNS.
