# QA independente — índices ordenados V2

Data: 2026-12-02. Primeira revisão de treap, catálogo e gateway. Sem achado de implementação confirmado neste snapshot. Não houve edição de produção por QA.

## Evidência

16/16 testes Node22.23.5, container sem rede, repo somente leitura e execução serial: 10 testes do especialista de dados e 6 contraprovas independentes. Log `/tmp/posta-qa-indexes-v2-directed.log`. Biome lint dos dois testes novos passou. Os quatro hashes principais foram comparados com o snapshot informado pelo especialista e eram idênticos após a execução; detalhes no JSON de hashes anexo.

Contraprovas independentes:

- 45 combinações de prefixo/limite de página, incluindo prefixo vazio, NUL interno, prefixos parecidos, Unicode composto/decomposto e emoji. Enumeração comparada a oracle independente de bytes UTF-8, sem confiar no sort codificado do próprio índice.
- Root autenticada podada indevidamente como faixa vazia, remoção de resultados, witness/ramo removido e next omitido são recusados.
- Mudanças em prefixo, limite, binding, namespace ou identidade de índice invalidam prova/cursor.
- Duplicata e remoção inexistente revertem também inserções anteriores do mesmo lote. Root obsoleta é recusada após mutação confirmada.
- Substituição de primary_key do nó e da imagem da folha primária impede leitura autorizada.
- Gateway retorna integralmente revisão, contato, nome e email contendo NUL; formas Unicode distintas permanecem distintas.

Testes existentes repetidos cobrem ordem de inserção determinística, ausência/faixa completa, due_at inclusivo, intenções terminais ainda enumeradas, cursor da raiz de índice vinculado à raiz global corrente, REPLACE com evicção, trigger fanout, exclusão, rollback e reabertura com nós desconhecidos.

## Limites para a próxima integração

A paginação de membros vincula tenant ao cursor, mas não demonstra por si só que a revisão pertence a esse tenant. A camada de domínio deve provar ownership de revisão/campanha/tenant através do read-set autenticado antes de agir. Esse ponto foi comunicado ao especialista de dados e ao orquestrador; a API não está admitida operacionalmente.

Esta revisão cobre os dois índices de agenda definidos, não índices PK/read-set ainda pendentes. Provas de faixa não substituem validação atual de consentimento, supressão, aprovação e relógio na publicação/transmissão. Migração/seleção operacional e scheduler automático continuam pendentes.

O especialista relatou gargalo de memória e custo na árvore primária; isso não foi medido independentemente neste recorte e não constitui aceite AC9. Ele iniciou depois uma otimização de multiprova primária e gateway: os novos bytes precisam de revisão própria, especialmente fronteiras omitidas e equivalência de root. O snapshot deste relatório não inclui essa otimização. Nenhum envio externo ou chamada AWS foi realizado.
