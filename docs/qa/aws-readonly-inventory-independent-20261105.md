# QA independente — inventário AWS somente leitura

**Data:** 2026-11-05. **Resultado:** CONCERNS para completude e semântica da saída; não é validação operacional nem prova de estado AWS. Nenhuma conta ou serviço AWS foi consultado.

## Achado — resposta incompleta é reportada como consulta completa

O formato declara `value: null` com motivo para dados indisponíveis e saída diferente de zero quando há falha parcial. Contudo, a transformação aceita objetos incompletos e produz campos aninhados `null` com `reason: null`. A CLI verifica somente `checks[*].reason` e termina com código zero. Isso impede o operador de distinguir ausência de dado de uma consulta completa.

**Reprodução independente:** usei um executável `aws` falso em diretório temporário, sem rede, que respondeu à identidade com a conta esperada e às oito consultas subsequentes com JSON incompleto. A CLI chamou nove comandos e retornou `exit 0`; `instance` continha `state`, `type` e `architecture` nulos com motivo nulo, e `sns_subscription` continha seis campos nulos com motivo nulo. Também retornou `matching_enabled_sns: false` e `event_types: []` para `EventDestinations: [{}]`, embora os dados sintéticos não sustentem a conclusão de que o destino está ausente. `production_ready` permaneceu `false`.

**Recomendação:** validar campos obrigatórios e tipos dos resultados antes de inferir valores; expressar cada dado ausente ou parcial com `null` e motivo explícito e sinalizar cobertura parcial ao processo. Uma lista AWS comprovadamente vazia pode ser diferente de um item malformado: não transformá-los no mesmo `false` ou zero confirmado. Acrescentar teste da CLI real com executável AWS falso e JSON parcial, preservando privacidade.

## Controles verificados

- A lista de comandos no código contém apenas STS `get-caller-identity`, CloudFormation/EC2/SSM `describe` e operações SES/SNS `get`. Não há `ssm send-command`, criação, exclusão ou alteração AWS no código analisado. A execução real dependeria do executável `aws`, das credenciais e da conta efetivamente usadas.
- Ensaio de subprocesso com `aws` falso e conta incorreta executou somente `sts get-caller-identity`, retornou `exit 1` e `account_mismatch`; o ARN sintético sensível não apareceu na saída. Identidade correta foi requisito antes das oito consultas no ensaio parcial.
- Os comandos reais usam `execFile` com argumentos separados, operação em allowlist, timeouts de conexão/leitura de cinco segundos, timeout global de quinze segundos e limite de saída; a classificação de erros é genérica. A interrupção física de um processo AWS real e o comportamento de sua rede não foram exercitados.
- `node --test tests/posta-aws-inventory.test.mjs`: **4/4**, exit 0. Não cobre o caso de campos aninhados ausentes acima, nem testa a AWS real. Testes sintéticos adicionais cobriram os subprocessos descritos.

## Proveniência

| Arquivo | SHA-256 |
| --- | --- |
| `scripts/posta-aws-inventory.mjs` | `e4578768b2a6994d27d640cc3e69cf113091b15e14d50d15ec3b815779b3356a` |
| `tests/posta-aws-inventory.test.mjs` | `3e62a6a35abd92df26e3d450d67fb94003a273eac9ac5e315d8007e8b3746718` |

A conta, suas permissões, servidor, envio, segredos, backups e estado de manutenção não foram consultados. Os ensaios não autorizam implantação, envio ou ação remota.
