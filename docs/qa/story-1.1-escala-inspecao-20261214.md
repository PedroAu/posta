# Story 1.1 · Escala da inspeção de revisão em 14/12/2026

Ensaios locais com dados sintéticos em Linux, imagem `node:26.14.0-bookworm` sem rede externa. A referência é o [registro de 14/12](../stories/1.1.story.md#dev-agent-record--consulta-de-campanhas-grandes-e-recusas-de-entrada--14122026) de `745c2f4`. Os resultados não habilitam fila, produção ou envio.

## O que foi medido

O cenário de consulta cria uma base temporária com um contato inscrito por pessoa, duas revisões, uma por campanha, e texto `'á"📬'.repeat(2400)` na revisão grande. Em cada execução a preparação do SQLite e a migração antecedem o cronômetro da CLI. O GET valida os totais solicitado e elegível, conteúdo Unicode intacto e ausência de endereços dos contatos. Neste ensaio o par FD7 é simulado em memória. A prova com processos separados é registrada à parte.

Para repetir na raiz do projeto em Linux com as dependências instaladas, usar os comandos a seguir. A preparação de 1.000 contatos leva vários minutos.

```sh
POSTA_INSPECT_CONTACTS=100 node --test --test-name-pattern='measures synthetic audience' tests/operational-campaign-revision-inspect.test.mjs
POSTA_INSPECT_CONTACTS=1000 node --test --test-name-pattern='measures synthetic audience' tests/operational-campaign-revision-inspect.test.mjs
python3 tests/linux/run-operational-campaign-revision-fd7.py inspect-1000
```

## Tempo da consulta em milissegundos

| Contatos | Antes | Após otimizar a árvore de linhas | Após otimizar também os índices | Bytes de resposta final |
| ---: | ---: | ---: | ---: | ---: |
| 100 | 4.026 | 2.250 | 1.309 | 20.458 |
| 1.000 | HTTP 503, depois 32.225 | 29.862 | 13.552 | 20.461 |

Uma amostra de sucesso por configuração com carga concorrente variável não prova latência estável. No código intermediário, uma execução adicional com profiler e 1.000 contatos atingiu o timeout da CLI. O perfil apontou 9.709 de 18.258 amostras na reconstrução de índices e cerca de 14 s acumulados em chamadas de `integrity_check`. Os tempos do profiler refletem também a instrumentação. Não há causa comprovada para o 503 original. O tratamento do erro permanece fechado.

## Três leituras em processos separados

Em `inspect-1000`, aplicação e MAIN rodaram em processos Linux distintos no mesmo socket FD7. A CLI autenticada recebeu a projeção local em 10.268 ms. O GET HTTP com o texto grande retornou 200 em 9.518 ms, com os 1.000 contatos solicitados e elegíveis, sem a lista de e-mails. A CLI repetiu a consulta original em 9.820 ms, com resposta idêntica. Não houve alteração nas aprovações ou nos jobs observados. O POST de aprovação permaneceu em 503.

Somente a espera pela preparação offline da base de 1.000 contatos dispõe de 360 s no runner. O modo padrão continua com 60 s de preparação. Cada uma das três consultas manteve a mesma restrição de 20 s do teste anterior. O processo selecionado CLOSED e a integração FD6 real continuam fora desta prova.

## Integridade

As duas transações de leitura seguem separadas pela observação da autoridade. Cada auditoria percorre todas as linhas, recalcula as raízes, confere catálogo, escopo, integridade SQLite, limites e transação. Não há compartilhamento de provas ou cache entre observações.

1. Para a raiz de cada tabela, a auditoria agrupa cópias iguais e ordena as chaves HMAC. Cada prefixo binário compartilhado é calculado uma vez. Os caminhos de filho único continuam computando e contando todos os níveis. O caminho original que gera provas de presença e ausência permanece como referência independente. A função nova descarta as cópias das linhas e a chave privada da reconstrução ao finalizar.
2. Um perfil intermediário de 100 contatos encontrou 483 de 842 amostras na reconstrução de índices ordenados. A auditoria agora deriva a árvore esperada em memória a partir das linhas de negócio com a mesma ordem, prioridades e rotações. Em seguida audita os nós persistidos, inclusive órfãos, contra essa raiz independente. A migração e a escrita incremental preservam o código de persistência anterior.
3. Os testes cobrem duplicatas, dados binários, nomes Unicode, ordem inversa, limites exatos, revogação, adulteração de linha mantendo a raiz gravada, adulteração de nó, entrada omitida ou adicional e ausência de escrita na auditoria.

## Limite observado antes da consulta de 15.000 contatos

Na fixture original a construção parou em `computeMainCommitment`. Uma contagem complementar somente em memória, antes da selagem, mediu o catálogo de negócio da base sintética. Usou o formato canônico de `scanMainCheckpointV2Table` e a identidade V2 de teste. Para cada tabela ordenou as chaves distintas. A primeira ocupa 257 nós. Cada chave seguinte acrescenta o comprimento em bits do XOR com sua antecessora. É o mesmo cálculo conferido com duas chaves no teste de capacidade.

| Medida | Amostra | Orçamento atual da fixture |
| --- | ---: | ---: |
| Linhas de negócio | 60.015 | 10.000 |
| Bytes de linhas canônicas V2 | 12.374.654 | 10.000.000 |
| Nós em `campaign_revision_members` | 7.267.414 | 1.000.000 por tabela |
| Nós em `contacts` | 3.648.399 | 1.000.000 por tabela |
| Nós em `intake_subscription_epochs` | 3.648.338 | 1.000.000 por tabela |

Os três conjuntos têm, respectivamente, 30.000, 15.000 e 15.000 linhas distintas. Identificadores e horários mudam entre execuções, portanto o total de nós e bytes pode variar. As contagens de V2 são uma projeção de capacidade, sem materialização de 14,6 milhões de nós. O limite de linhas sozinho já impede a preparação em V1. Aumentar apenas esse teto deixaria os demais limites insuficientes. É preciso validar o orçamento completo de memória, disco, tempo e recuperação antes de selecionar uma base maior. Nenhum limite operacional foi aumentado.
