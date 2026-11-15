# Plano de indexação econômica com Graphify

Data: 12/11/2026. Estado: plano proposto; nenhuma extração ou configuração de indexação foi executada nesta etapa.

## Objetivo

Construir um mapa útil do Posta para localizar código, contratos e decisões com pouco contexto por consulta. A economia deve vir de extração estrutural local, seleção de fontes, cache e recuperação delimitada. A quantidade de arquivos, isoladamente, não determina o custo de tokens.

## Diagnóstico medido

Inventário somente leitura pelo Graphify instalado, respeitando as exclusões atuais do projeto:

| Grupo | Código/configuração | Documentos | Imagens |
| --- | ---: | ---: | ---: |
| server | 117 | 0 | 0 |
| src | 16 | 0 | 0 |
| scripts | 87 | 0 | 0 |
| infra | 44 | 2 | 0 |
| tests | 208 | 1 | 0 |
| docs | 79 | 296 | 58 |
| .ai | 12 | 11 | 0 |
| .aiox | 0 | 1 | 0 |
| Raiz | 6 | 3 | 0 |
| **Total** | **569** | **314** | **58** |

O corpus tem 941 arquivos; a estimativa de palavras do detector é aproximadamente 810 mil. Ela não representa tokens faturados. Entre os arquivos classificados como código há 129 JSON; essa classificação não garante símbolos ou relações úteis. O detector ignorou `tests/fixtures/sns-synthetic-cert/cert.pem` e `key.pem`.

Extensões principais: 341 `.mjs`, 61 `.py`, 14 `.tsx` e 6 `.ts`. A instalação possui despacho para `.mjs` e parser TSX, mas a cobertura efetiva será verificada no piloto. Documentos extensos incluem `docs/implantacao-posta-producao.md` (~18,4 mil palavras), `docs/stories/1.1.story.md` (~10,3 mil) e ADR-018 (~8,1 mil).

## 1. Inventário e seleção reproduzível

- Usar uma única raiz: o diretório do projeto. Preservar caminhos relativos a ela e IDs estáveis em todas as fases. Evitar grafos independentes por pasta que percam imports entre frontend, backend e scripts.
- Criar uma lista explícita de inclusão por camada. Aplicar `.gitignore` e exclusões adicionais para artefatos gerados, caches, backups, dados operacionais, credenciais e o próprio `graphify-out/`.
- Manter inicialmente fora do conteúdo semântico: imagens, evidências brutas, dumps, fixtures, relatórios repetidos, `.ai`, `.aiox` e framework AIOX. Registrar as omissões no relatório de cobertura.
- Criar catálogo local dos documentos com caminho, hash, tamanho, títulos e links. Essa etapa é determinística: não enviar o texto integral ao modelo.
- Registrar versão do Graphify, parâmetros, lista selecionada e estado do Git, incluindo hashes dos arquivos modificados. O working tree atual contém alterações que precisam ser representadas no índice.

Entregável: manifesto de escopo e inventário, sem extração semântica.

## 2. Piloto estrutural: aplicação

Indexar os 133 arquivos detectados em `server/` e `src/`, mais configurações da raiz selecionadas por utilidade (`package.json`, TypeScript e Vite). Excluir o lockfile do grafo inicial. Ler código como dados; não executar scripts da aplicação.

Usar AST local para arquivos suportados. Não enviar o código ao LLM para reproduzir imports, definições e chamadas que o parser já obtém. Verificar separadamente SQL, shell e JSON quando essas extensões entrarem no escopo: arquivos detectados sem extração devem aparecer como lacunas.

Preservar direção de chamadas/imports e distinguir tipos de relação. Verificar colapso de relações entre os mesmos endpoints antes de escolher a representação final. Executar diagnóstico de integridade e registrar arestas ausentes, pendentes, autorreferências e relações colapsadas.

Validar amostras contra as fontes: `server/index.mjs`, `server/app.mjs`, `server/app-core.mjs`, `server/bootstrap-v2-core.mjs`, `src/ApprovalPanel.tsx` e `src/QueueControls.tsx`. Não considerar um arquivo coberto apenas porque gerou um nó genérico.

Entregáveis: `graphify-out/graph.json`, relatório de cobertura e manifesto. Agrupamento local; rótulos inicialmente por domínio/pasta, sem chamada adicional a modelo. HTML após estabilizar o piloto; acima de 5.000 nós, avisar e usar visualização agregada.

## 3. Documentação semântica selecionada

Priorizar perguntas úteis antes de escolher os trechos. Lista inicial de fontes candidatas:

- `README.md` e `docs/README.md`: navegação e entrada no projeto.
- `docs/estado-do-projeto.md`: recorte atual, com seus limites e referências históricas.
- `docs/product/posta-core-parity-prd.md` e `docs/architecture/posta-core-parity-architecture.md`: escopo e desenho.
- `docs/stories/README.md` e `docs/stories/1.1.story.md`: dependências, estado, critérios e bloqueios pertinentes.
- ADR-002, ADR-017, ADR-018 e ADR-019: aprovação, integração V2, autoridade de frescor e agendamento.

Selecionar seções com base em títulos e perguntas; não ingerir automaticamente cada fonte inteira. A seleção acima é candidata, sujeita ao orçamento. Consultar o plano de implantação e os relatórios de QA por referência quando a pergunta precisar deles.

Política inicial de orçamento, proposta para a execução:

| Operação | Limite proposto |
| --- | --- |
| Primeira extração semântica | Até 20 mil tokens de trechos-fonte e 5 mil de saída |
| Lote semântico | Até 3 mil tokens de trechos-fonte, agrupados por assunto |
| Recuperação normal | 1.500 tokens de resultado do grafo |
| Ampliação de uma consulta | Até 3 mil tokens de resultado, se houver lacuna concreta |

Os limites de trechos-fonte não incluem prompts, raciocínio, respostas ou ferramentas da sessão. Usar contagem do tokenizer do modelo quando disponível; caso contrário, apresentar estimativa explícita e margem. Essas metas não são garantia de teto rígido da plataforma. Ao atingir o limite, preservar o trabalho e registrar o restante como pendente.

Extrair relações complementares: decisão que restringe um fluxo, critério que se aplica a um módulo, dependência de story e evidência referenciada. Cada afirmação deve ter caminho, seção/linhas e hash da fonte. Distinguir extraído, inferido e ambíguo. Proposta, código local, ensaio sintético e operação implantada devem permanecer estados separados. Conflitos entre documentos devem ser visíveis; data mais recente, sozinha, não decide autoridade.

## 4. Expansão guiada por lacunas

- Adicionar `scripts/` e `infra/` estruturalmente após validar a aplicação; priorizar scripts importados/referenciados pelo núcleo. SQL embutido, rotas dinâmicas e infraestrutura podem exigir complementação específica.
- Adicionar testes relacionados aos fluxos consultados, sem colocar todos os fixtures e relatórios no contexto. A existência de um teste não comprova aprovação ou implantação.
- Expandir documentos apenas quando uma pergunta de validação não puder ser respondida com evidência suficiente.
- Manter um único grafo com camadas identificáveis. A camada estrutural continua utilizável mesmo se a extração semântica estiver incompleta.

## 5. Atualização incremental e cache

- Usar hashes de conteúdo e manifesto, sem depender apenas de mtime ou de arquivos commitados. Uma segunda execução sem mudanças deve fazer zero extrações semânticas.
- Reextrair código alterado localmente; atualizar resolução de imports/arestas afetadas e verificar referências vindas de arquivos inalterados. Não reconstruir documentação porque um `.mjs` mudou.
- Para documentos selecionados, usar cache por hash do trecho + versão do extrator/prompt/modelo + configuração. Reprocessar apenas trechos alterados, preservando a identidade de fonte; não assumir que o cache nativo já opera por seção.
- Tratar remoções e renomeações explicitamente; retirar nós/arestas obsoletos. Não marcar extração semântica falha como concluída. Fonte alterada ainda não reprocessada deve aparecer como desatualizada.
- Escrever em área temporária e promover o resultado validado; preservar o último grafo íntegro. Mudanças de escopo e atualização de versão precisam de comparação antes/depois.
- Começar com execução manual. Hooks e watch ficam para depois da validação incremental.

## 6. Consultas e prova de utilidade

Buscar primeiro no vocabulário real do grafo, usar sementes específicas e limitar resultados. Ler nas fontes apenas os trechos necessários para confirmar a resposta. Não imprimir `graph.json`, inventários extensos ou documentos completos no chat. Guardar vocabulário/índice local para não reapresentar todos os rótulos a cada pergunta.

Validar com estas perguntas:

1. Como o entrypoint chega à aplicação e ao core V2? O que ainda falta conectar?
2. Como revisão, aprovação e audiência se relacionam?
3. Onde são registrados e reconciliados os pedidos de agendamento?
4. Quais módulos participam do descadastro, ingresso durável e replay?
5. Quais decisões/documentos restringem produção e saída de manutenção?

Aceitação: cada resposta apresenta fontes verificáveis e distingue ausência de cobertura de ausência de implementação. Comparar a resposta com leitura dirigida das fontes; o grafo pode localizar evidências sem conter toda a resposta.

Medir arquivos selecionados, extraídos, omitidos e falhos; nós e relações; cache hits; trechos desatualizados; duração; tokens de entrada/saída disponíveis. Tokens de sessão indisponíveis devem ser registrados como indisponíveis, nunca como zero. A AST não exige inferência LLM; planejar, inspecionar resultados e responder nesta sessão consome tokens.

Comparar o volume de contexto recuperado para as cinco perguntas com uma busca dirigida equivalente. Não prometer percentual de economia antes dessa medição nem usar leitura integral do repositório como única referência de comparação.

## Ordem recomendada e entregáveis

1. Manifesto e catálogo determinísticos.
2. Grafo estrutural de `server/` + `src/` e verificação de cobertura.
3. Pequena camada semântica das fontes centrais, dentro do orçamento.
4. Cinco consultas de validação e simulação de atualização sem mudanças/alteração/remoção em cópia isolada.
5. Expansão de scripts, infraestrutura, testes e documentos conforme lacunas; HTML e guia curto de uso.

Implementação futura: política de seleção versionada, manifesto/cache/relatórios locais em `graphify-out/` e instrução de consulta para agentes. A localização da saída e sua exclusão do Git devem ser definidas na implementação; este plano não altera `.gitignore`, configurações de agentes ou código da aplicação.
