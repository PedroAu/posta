# Ensaio isolado de autorização DynamoDB

Objetivo: verificar, com credenciais efetivas e uma transação real, a política candidata do mediador após a divergência observada no simulador IAM. Este ensaio não comprova contenção física, recuperação, permissões da role DLQ ou prontidão para produção.

O pacote local consiste em `scripts/prepare-iam-transaction-drill.py`, `scripts/aws-iam-transaction-drill.py` e `infra/aws/candidates/mediator-execution-role.json`. Os arquivos devem manter a mesma estrutura de diretórios no CloudShell. Antes de executar, conferir os hashes locais e transferidos e a conta. O executor exige identidade root da conta 620444453976 e região us-east-2; caso contrário, encerra sem criar a stack.

A stack temporária cria uma tabela DynamoDB sob demanda e uma role IAM com acesso restrito àquela tabela e confiança restrita ao root dessa conta. Uma sessão da role dura 15 minutos. O teste usa registros sintéticos e não acessa o banco, a fila ou o SES do Posta. Há possibilidade de custo pequeno e de persistência de recursos após falha abrupta; credenciais emitidas podem permanecer válidas até expirar, mesmo após a limpeza.

O executor confere a identidade física dos recursos da stack e o ARN da tabela antes de gravar, testa a transação e operações proibidas, remove a stack e consulta DynamoDB e IAM para verificar a remoção da tabela e role. Uma resposta perdida, falha de limpeza ou impossibilidade de identificar os recursos exige investigação manual; não repetir nem considerar limpeza comprovada. A saída contém nome da stack e resultados agregados. Caso a criação falhe antes de serem identificados os recursos, exclusão da stack não equivale a verificação independente da ausência deles.

Aceite: transação e leitura esperadas passam, operações diretas ou em outra partição são negadas, condição falsa é rejeitada e a remoção independente da tabela e role é confirmada. Qualquer outro resultado é falha ou inconclusivo. A autorização para este ensaio não autoriza corte, implantação ou envio.
