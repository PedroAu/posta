# Reversão após efeitos no clone sintético do corte

A cópia V0 íntegra continua isolada. Quando o clone 0018 conserva uma supressão e um evento gravados após o corte simulado, voltar à imagem anterior deixaria esses registros fora da base em uso. A V0 restaurada também conserva a senha e a sessão antigas da variante sintética. A Story 1.1.2 segue em Draft. [Protocolo administrativo candidato](story-1-1-2-v0-admin-protocol-20261215.md) · [Prova de credenciais e recuperação](story-1-1-2-v0-recovery-20261215.md)

## Ensaio de AC3 e AC5, vetores V16 e V17

O teste prepara a variante sintética fixada, materializa a candidata 0018 e reconcilia em outro processo. Simula o corte com um clone local da candidata e restaura os bytes da origem em outro inode. Um observador do teste guarda a referência mais recente em diretório temporário separado. A referência vincula a tentativa, a intenção, a identidade e o digest do clone e a condição simulada dos efeitos externos. [Plano sintético selado](story-1-1-2-v0-conversion-plan-20261215.md) · [Materializador](story-1-1-2-v0-materializer-20261215.md) · [Matriz adversarial](story-1-1-2-v0-adversarial-matrix-candidate-20261204.md)

Cada consulta abre um processo novo e lê somente as imagens descartáveis. Confere os recibos do materializador, os pins de arquivo, a ausência de WAL, SHM e journal e a integridade SQLite. A comparação da V0 usa o auditor do plano. No 0018, a comparação confere projeções de contatos, supressões, jobs, feedback e eventos por tipo SQLite, bytes e multiplicidade. A saída informa somente o resultado e nomes de famílias alteradas.

| Contraprova | Resultado observado |
| --- | --- |
| Clone com os mesmos bytes da candidata no corte e observação quieta | Duas leituras confirmaram somente a cópia histórica, com `legacyWritable=false`. |
| Processo escritor confirmou um contato, uma supressão, um evento e nova data do feedback, depois encerrou sem resposta | Com a observação antiga, a consulta retornou `unknown`. Após a observação do estado gravado, duas leituras retornaram `reconciliation_required`. A mudança de feedback foi detectada mesmo sem alterar a contagem de linhas. |
| Reposição dos bytes anteriores no mesmo inode do clone, mantendo a observação do commit posterior | A nova leitura retornou `unknown`. A cópia preservada para a contraprova manteve a supressão e o evento confirmados. |
| Efeito externo inconclusivo com bytes iguais aos do corte | `reconciliation_required`. |
| Alteração em campanha fora das cinco famílias comparadas | `reconciliation_required` pelo digest de todo o SQLite, com lista de famílias vazia. |
| Observação ausente, tentativa diferente, estado externo inválido ou sidecar inesperado | `unknown`. O sidecar de teste permaneceu intacto. |

Todos os resultados conservaram `state=UNKNOWN`, `legacyWritable=false`, `migrationSourceEligible=false`, `activationPermitted=false`, `selection=false`, `ack=false` e `send=false`. A V0 restaurada e a candidata original conservaram os pins. Os efeitos foram inseridos diretamente no SQLite sintético e a referência externa foi simulada. Permanecem pendentes a cobertura de efeitos de ingressos e do provedor, a contenção concorrente de escritores, uma referência externa com autoridade e proteção a recuos conjuntos, a reconciliação efetiva desses efeitos, a retenção produtiva e a revisão independente. A restauração cifrada é tratada no ensaio de custódia. [Ensaio cifrado](story-1-1-2-v0-vault-20261215.md)

## Reprodução

Node 26.14.0 e SQLite 3.54.1. Foco novo com **3/3** testes. Foco V0 rastreado mais o novo teste com **37/37**, sem skips ou falhas. Lint dirigido aprovado.

```sh
node --test tests/legacy-v0-cut-reversal.test.mjs
git ls-files -z 'tests/legacy-v0-*.test.mjs' 'tests/qa-legacy-v0-*.test.mjs' | xargs -0 node --test tests/legacy-v0-cut-reversal.test.mjs
./node_modules/.bin/biome lint tests/helpers/legacy-v0-cut-reversal-oracle.mjs tests/legacy-v0-cut-reversal.test.mjs
shasum -a 256 tests/helpers/legacy-v0-cut-reversal-oracle.mjs tests/legacy-v0-cut-reversal.test.mjs
```

| Arquivo | SHA-256 |
| --- | --- |
| [Oráculo em processo novo](../../tests/helpers/legacy-v0-cut-reversal-oracle.mjs) | `9cb72a1a562a9ed68612db962d26f9686b6a84875f647616204a5ac4264e36cd` |
| [Teste e contraprovas](../../tests/legacy-v0-cut-reversal.test.mjs) | `ed4311e4f45c6f48dc90593426e53ea28b22b582d3eac3c77a6e5bc3cdf397a8` |
