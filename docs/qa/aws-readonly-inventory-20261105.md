# Inventário AWS somente leitura — preparação local

**Data:** 05/11/2026. **Estado:** implementado e testado com respostas sintéticas; sem consulta AWS nesta implementação, sem evidência do servidor atual e sem liberação operacional.

`node scripts/posta-aws-inventory.mjs --profile <perfil>` consulta primeiro STS e recusa consultas adicionais se a conta divergir da registrada. Em seguida, consulta apenas operações fixas de leitura para as stacks históricas, instância EC2 registrada, presença e estado SSM, conta e identidade SES, destino SNS e atributos da assinatura histórica. As respostas são resumidas sem devolver ARN de identidade, conteúdo bruto ou erros originais; uma consulta indisponível é representada por `value: null` e motivo genérico. Falha parcial ou identidade não verificada produz saída diferente de zero. Nenhuma saída concede prontidão: `production_ready` permanece `false`.

O comando não executa Run Command nem lê arquivos, credenciais, banco, flags de envio, backups ou processos do host; não cria recursos, não altera AWS e não envia mensagens. Não verifica autoridade externa, frescor, custo, cobertura de eventos, isolamento, integridade ou restauração. Uma stack de nome igual não garante integridade de seus recursos e ausência de dados não é falha comprovada. O identificador de instância, tópico e assinatura é histórico, não descoberta dinâmica; divergências exigem investigação separada. Variáveis de endpoint AWS configuradas são ignoradas; não há retry automático, prompt automático ou fallback para credenciais da instância.

## Verificações

- `node --test tests/posta-aws-inventory.test.mjs`: **7/7, exit 0**, respostas sintéticas, nenhuma chamada AWS; cobre conta errada, sessão expirada, permissões insuficientes, resposta incompleta, sigilo de erros e prontidão sempre falsa. Após [QA independente](aws-readonly-inventory-independent-20261105.md), verifica campos aninhados ausentes, destino SNS malformado e execução real da CLI com executável AWS falso: resultados parciais apresentam motivo e exit 1. Após [rechecagem independente](aws-readonly-inventory-independent-recheck-20261105.md), interpreta `FilterPolicy` como objeto JSON: objeto vazio é ausência de filtro, objeto com chaves é filtro presente; JSON inválido, tipo diferente de objeto e ausência produzem `null` e resposta parcial.
- `npx biome lint scripts/posta-aws-inventory.mjs tests/posta-aws-inventory.test.mjs`: **exit 0**.
- Não foi executado o comando de inventário contra a conta; sessões locais foram reportadas expiradas em verificação anterior. Para evidência ao vivo é necessária autenticação válida e consulta explícita, seguida de avaliação do escopo e das lacunas do relatório.

| Arquivo | SHA-256 |
| --- | --- |
| `scripts/posta-aws-inventory.mjs` | `fc0c9a67d7fa3964dddf88cd409a41b082b00b7e5cc8fae6efcc46448da46a42` |
| `tests/posta-aws-inventory.test.mjs` | `04bc67798a9e8ed2a108a6c0bc52fbb778af9e205e52e39e445d53a57344c186` |

Os testes não comprovam permissões IAM, versão de AWS CLI, rede, comportamento do serviço AWS ou execução no servidor. Revisão independente de comandos e saída é necessária antes de usar o relatório para decisão operacional.
