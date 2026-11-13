# Revisão QA provisória — Story 0.1

**Data:** 2026-11-03  
**Revisora:** Quinn / @qa  
**Situação:** FAIL recomendado; revisão provisória, sem gate formal nem mudança de status por instrução da coordenação.  
**Código revisado:** `server/migrations/runner.mjs` SHA-256 `4e8a3805d5bb1e16e54f7d7a0fb92a7fccaccfa7d684c716bb19180f4807f8f0`; `tests/migrations.test.mjs` SHA-256 `6ec0ba4e6cd9e10cfd815f3fcfce3c7665f400bb561c8de7d26b12df10c12f25`.

## Achado HIGH — backup e conexão podem apontar para bancos diferentes

`applyUp` e `applyDown` recebem separadamente `db` e `databasePath`; o lock e a alteração são aplicados na conexão, mas a cópia abre outro arquivo pelo caminho fornecido (runner linhas 324–348, 424–454 e 487–530). Não há verificação de que ambos representam o mesmo banco. A CLI atual passa a mesma variável, mas o contrato de API exportada não impõe a identidade nem impede substituição de caminho.

Reprodução exclusivamente em diretório temporário: criar bancos A e B com marcador distinto; passar `db` de A e `databasePath` de B para `applyUp`. Resultado observado: `{"target":"A","backup":"B","changed":true}`. A migração modificou A enquanto o backup e seu manifesto representam B. Uma restauração com essa cópia pode perder o estado de A. `applyDown` apresenta o mesmo desenho, embora essa direção não tenha sido executada nesta reprodução.

**Ação:** vincular a origem do snapshot à identidade real da conexão protegida, recusar divergência antes de gerar backup ou mudar schema, e testar `up` e `down` com dois bancos, aliases e substituições de caminho relevantes. Validar também que o lock cobre exatamente o arquivo copiado. Evitar depender apenas de comparação textual de caminhos.

## Rastreabilidade e verificações

| AC | Evidência examinada | Resultado provisório |
| --- | --- | --- |
| 1 | Catálogo ordenado, ledger e checksums; testes de banco novo e legado | Coberto pelos testes existentes |
| 2 | CLI, preflight read-only e testes de fila/gates; estado separado de validade e prontidão | Coberto pelos testes existentes |
| 3 | Lock precede backup; teste de concorrência up/down passa; backup de origem diferente reproduzido | **FAIL**: cópia não está vinculada à conexão mutada |
| 4 | Fixture e comparação schema-aware dos grupos e campos protegidos | Coberto pelo teste negativo por coluna; não se estende à identidade do arquivo |
| 5 | Teste de reexecução sem segunda migration/backup | Coberto pelos testes existentes |
| 6 | Testes usam adaptadores controlados; saída da suíte registra `externalSends=0` | Coberto localmente; nenhum provedor real foi consultado |
| 7 | Testes de rollback reversível e recusa de irreversível | Coberto para caminhos exercitados; falha de identidade do backup também afeta down |
| 8 | Guia documenta versão, limites e rollback | Presente; atualizar após correção de identidade |

Os quatro gates passaram: `npm run lint` (43 arquivos), `npm run typecheck`, `npm test` (80/80; `externalSends=0` em cenário sintético) e `npm run build`. Os 12 testes específicos de migração estão incluídos na suíte e passaram, inclusive concorrência e diretório existente. Não houve execução com banco operacional nem acesso a provedor; o build local não comprova implantação. CodeRabbit está desativado na configuração do projeto; esta revisão foi manual.

O cenário reproduzido ocorreu após o conjunto de testes e usou apenas arquivos criados dentro de diretório temporário próprio, removido ao final. Não foi alterada a story nem criado gate formal: a decisão deve ser persistida em conjunto com a transição de lifecycle somente após coordenação e nova revisão dos bytes corrigidos.
