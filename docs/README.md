# Documentação da Posta

Revisão documental: **25/10/2026**. Comece pelo [estado consolidado](estado-do-projeto.md), que distingue código local, evidências datadas de produção e pendências. O estado operacional foi atualizado pela [publicação verificada de 19/10](publicacao-fila-contatos-20261019.md); as auditorias técnicas anteriores mantêm suas datas e limites. O plano de evolução de 25/10 é documental e não comprova implementação, deploy ou operação.

## Guias de referência

| Necessidade | Documento responsável |
|---|---|
| Instalar e abrir o projeto | [README do projeto](../README.md) |
| Saber o último estado comprovado e os limites | [Estado do projeto](estado-do-projeto.md) |
| Operar contatos, campanhas e resultados | [Guia operacional](operacao.md) |
| Parar envios, diagnosticar, restaurar e voltar uma versão | [Recuperação e incidentes](recuperacao-e-incidentes.md) |
| Alterar, revisar e preparar uma release | [Guia de desenvolvimento](desenvolvimento.md) |
| Versionar schema, executar preflight e preparar rollback | [Migrações SQLite](migracoes.md) |
| Consultar entradas, saídas e erros HTTP | [Contrato da API](api.md) |
| Tratar dados, consentimento e solicitações | [Governança de dados](governanca-de-dados.md) |
| Entender componentes e decisões existentes | [Arquitetura](brownfield-architecture.md) |
| Consultar infraestrutura e configuração | [Implantação AWS](aws-implantacao.md) |
| Consultar critérios do piloto próprio | [Piloto RH Cursos](piloto-rh-cursos.md) |
| Consultar hipóteses de comercialização | [Brief de produto](PRODUCT-BRIEF.md) |
| Consultar requisitos da evolução do núcleo | [PRD Posta Core Parity](product/posta-core-parity-prd.md) |
| Consultar arquitetura e migração propostas | [Arquitetura evolutiva](architecture/posta-core-parity-architecture.md) |
| Consultar ordem, dependências e estado das stories | [Backlog AIOX local](stories/README.md) |
| Consultar validação independente das stories | [Parecer do Product Owner](stories/po-validation.md) |
| Consultar impacto e gates do bootstrap AIOX | [Prontidão do bootstrap local](aiox-bootstrap-readiness-20261025.md) |
| Consultar o bootstrap AIOX/Git efetivamente executado | [Relatório do bootstrap local](aiox-bootstrap-local-20261025.md) |

## Registros e evidências datadas

| Data da evidência | Registro | Limite |
|---|---|---|
| 11/10 | [Pesquisa funcional](engenharia-reversa.md) | Referências e desenho inicial, sem paridade integral com outros produtos |
| 11–12/10 | [Conferência inicial do SES](aws-ses-verificacao.md) | Fotografia anterior à saída do sandbox |
| 12/10 | [Validação inicial](validacao.md) e [capacidade de 15 mil](capacidade-15mil.md) | Testes locais/sintéticos; não são envios em volume |
| 12–13/10 | [Orçamento AWS](orcamento-aws.md) | Estimativa histórica, sem atualização de tarifas nesta revisão |
| 13/10 | [Implantação](implantacao-20261013.md) e [aprovação SES](ses-pedido-producao.md) | Publicação e acesso de produção não autorizam uma campanha |
| 13/10 | [Importador e teste entregue](importacao-e-teste-20261013.md) | Um teste ao proprietário; entrega ao servidor de destino |
| 15/10 | [Checklist de arquitetura](architect-checklist-report-20261015.md) e [análise de segurança](security-analysis-20261015.md) | Resultados históricos; esta revisão não recalculou notas nem auditorias |
| 19/10 | [Importação do histórico](../data/imports/historico-20261019/resultado.md) | Registro privado local; não acompanha cópias sem `data/` |
| 19/10 | [Revisão documental](revisao-documental-20261019.md) | Consistência documental e links locais, anterior à implementação |
| 19/10 | [Implementação de fila e contatos](implementacao-fila-contatos-20261019.md) | Implementação e testes sintéticos; publicação posterior registrada abaixo |
| 19/10 | [Publicação autorizada](publicacao-fila-contatos-20261019.md) | Publicada e verificada no host/HTTPS; 305 tags aplicadas, ambos os controles de envio false |
| 25/10 | [PRD](product/posta-core-parity-prd.md), [arquitetura evolutiva](architecture/posta-core-parity-architecture.md), [backlog](stories/README.md) e [validação PO](stories/po-validation.md) | Planejamento local; nenhuma story foi promovida formalmente e nenhum código, deploy, gate ou envio foi autorizado |
| 25/10 | [Prontidão do bootstrap AIOX](aiox-bootstrap-readiness-20261025.md) | Simulação local sem escrita; bootstrap amplo de GitHub foi recusado por exceder o gate autorizado |
| 25/10 | [Bootstrap AIOX/Git local](aiox-bootstrap-local-20261025.md) | AIOX 5.4.1 e Git local validados; zero remotos/commits, integrações externas desativadas e código/dados preservados por hash |

## Como manter a documentação

O código local define o comportamento da cópia local. A configuração declarada descreve a implantação pretendida; somente evidência da release/host demonstra o que foi publicado. Uma aprovação registra seu escopo e não se amplia por inferência.

O [estado do projeto](estado-do-projeto.md) concentra os últimos resultados **por assunto**. Um arquivo chamado `current.json` não é uma consulta ao vivo e pode ser mais antigo que outro registro. Use a data, o ambiente e o escopo da evidência. Preserve relatórios históricos e acrescente notas de atualização; não substitua resultados antigos por resultados de outro teste.

Mantenha este índice quando adicionar um guia e siga a [matriz de atualização](desenvolvimento.md#documentação-por-tipo-de-mudança). Procedimentos descrevem como executar uma operação futura; não comprovam que ela foi executada. Evidências operacionais e dados de clientes são privados.
