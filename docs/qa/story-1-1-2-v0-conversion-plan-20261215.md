# Plano de conversão V0 → 0018 da amostra · 15/12/2026

**Story 1.1.2 · AC1–3 e AC6 parciais.** O selo local cobre o [plano compilado](story-1-1-2-v0-conversion-plan-20261215.json) `POSTA_V0_TO_0018_SYNTHETIC_CONVERSION_V1`. O SHA-256 dos bytes UTF-8, com indentação de dois espaços e LF final, é `e69c15b9d009f460e3a9c8f5bf57f88df3c0cee3d3b32c9e474c9b4759ebb9c7`. O [plano de custódia anterior](story-1-1-2-v0-fixture-plan-20261215.json) conserva seu selo e seus limites.

## Contrato e limites

- **Entrada.** Apenas a [variante sintética de credenciais](story-1-1-2-v0-recovery-20261215.md) com sessão vigente em 15/12 às 12h UTC, chave histórica de teste e senha sintética válida. Os 52 campos estáveis têm comparação por tabela, linha, tipo, bytes e multiplicidade. O hash da senha admite sal aleatório de 16 bytes, exige formato e bytes exatos e autenticação. O SQL original com senha inerte continua como evidência histórica. Qualquer outra população é recusada.
- **Transformação.** Cada endereço indica grupo e ação. Os 30 P e 16 D preservam os valores da amostra. Os outros quatro D exigem nome de chave fixo, chave nova, hash de senha substituída e token novo do job local suprimido. Os três H? ficam fora do destino. A ordem de inserção respeita dependências. As migrations 0001–0018 rodam sobre uma futura cópia descartável preparada com essas regras. O plano fixa os arquivos e o instante do ledger.
- **Conferência.** O verificador confere 49 artefatos antes de importar o compilador e exige recompilação idêntica. O auditor compara as 52 tabelas do destino, seus 315 objetos de catálogo, os 46 campos preservados e as sete exceções, incluindo sessão ausente. A comparação do DDL bruto inclui o ledger que o catálogo normalizado exclui. Cada linha do ledger e das três projeções da fila precisa coincidir em conteúdo e tipo.
- **Uso no ensaio.** Chamar `await openSyntheticConversionPlan()` sem argumentos. Exigir `checkSource(source)` antes de preparar uma cópia e `checkDestination(source, target, witness)` após reabertura. A referência privada de teste contém `newHash`, `newPassword`, `newKey` e `localToken`. Nunca expor esses valores. O auditor é complementar ao recibo de tentativa e à identidade física dos arquivos, que continuam sob o contrato de recuperação.
- **Fronteira.** A raiz de confiança é o verificador local revisado. O selo não protege contra substituição conjunta dessa raiz e dos arquivos ou contra escrita concorrente durante a leitura. As duas bases do teste foram preparadas independentemente. `conversionPlanSealed=true` refere-se a este plano sintético. `materializer=null`, estado `UNKNOWN`, seleção, ativação, elegibilidade, ACK e envio falsos. Não há autorização de nova linhagem.

## Checklist

- [x] Mapear as 53 colunas, fixar os conjuntos de leitura, dependências, catálogo e regras restritas à amostra.
- [x] Recompilar e recusar alterações de plano, de cada artefato, de versão, de migração, de dados, de credenciais e de ledger. Node 26.14.0, 29/29 testes focados sem skips e lint dirigido aprovado.
- [ ] Revisão independente de QA e decisão do PO para materializador descartável. A execução do conversor, a concorrência, as quedas e a recuperação operacional permanecem abertas.

```sh
node --test tests/legacy-v0-*.test.mjs tests/qa-legacy-v0-*.test.mjs
./node_modules/.bin/biome lint tests/legacy-v0-conversion-plan.test.mjs tests/helpers/legacy-v0-conversion-*.mjs
```

## File List

- `docs/qa/story-1-1-2-v0-conversion-plan-20261215.md` e `docs/qa/story-1-1-2-v0-conversion-plan-20261215.json`
- `tests/helpers/legacy-v0-conversion-compiler.mjs` e `tests/helpers/legacy-v0-conversion-audit.mjs`, hashes em `artifacts` no plano
- `tests/helpers/legacy-v0-conversion-seal.mjs` · SHA-256 `79cf1274df48639b014d801f99bdb423ca091ccf558b0bce27c0c3138917ec46`
- `tests/legacy-v0-conversion-plan.test.mjs` · SHA-256 `71981f94602fd951af7ddd48c450a8ecd5e0259e4bdda3cc27f6e66550d1b6e3`
