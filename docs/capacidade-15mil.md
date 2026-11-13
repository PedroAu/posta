# Capacidade de até 15 mil — 12/10/2026

> Evidência de capacidade sintética de 12/10/2026, sem novo teste nesta revisão de 19/10. O status AWS posterior foi atualizado ao final; consulte o [estado consolidado](estado-do-projeto.md).

Meta do proprietário: até 15 mil envios no total, distribuídos entre categorias. A origem informada são clientes/alunos que se cadastram para receber divulgações.

## O que a Posta permite

O CSV aceita até **15.000 contatos por arquivo**, com arquivo limitado a 1.500.000 bytes na interface e campo CSV limitado a 1.500.000 caracteres na API. A coluna `tag` define o grupo de cada contato. No editor, **Todos os contatos inscritos** reúne os grupos; escolher um segmento restringe a campanha àquela tag. Cancelados e contatos sem consentimento ficam fora da fila.

A cota é compartilhada entre as categorias. A fila já reservada entra no cálculo, impedindo que uma segunda campanha comprometa mais mensagens que o SES disponibiliza. A base não ganha uma cota separada para cada categoria. O volume de base e a quantidade de envios são diferentes: enviar duas campanhas à mesma pessoa consome dois envios.

## Ajuste de desempenho

O cadastro passou a consultar somente o contato recém-inserido, com escopo da organização, em vez de reler a base inteira após cada inclusão. A criação da fila reutiliza o comando de inserção dentro da transação. Consentimento, deduplicação e supressões continuam sendo aplicados.

O teste HTTP usou um único CSV com **15.000 contatos fictícios em três categorias**, além de outra conta isolada. Reimportar um grupo não duplicou emails; um arquivo de 15.001 linhas foi rejeitado sem inserir contatos. Após cancelar um contato de cada grupo, a campanha geral criou **14.997 mensagens**, com destinatários e tokens únicos e HTML personalizado. Uma segunda campanha de categoria foi bloqueada por ultrapassar a cota disponível já reservada.

O teste não executou o worker nem chamou o envio do SES. Utilizou SQLite em memória e AWS simulada; não comprova desempenho da interface com 15 mil registros, tempo de transmissão na AWS ou entrega real.

Evidências: [33 testes de backend](evidence/capacity-backend-tests.log), [build](evidence/capacity-build.log), [cadastro antes](evidence/contact-capacity-baseline.json) e [cadastro depois](evidence/contact-capacity-after.json).

A imagem de produção também foi reconstruída. O cadastro de 15.000 contatos fictícios passou em Node 22.23.3, com usuário sem privilégios e filesystem raiz sem escrita, sem portas publicadas ou chamadas de rede. [Registro Docker](evidence/capacity-docker-runtime.json). A [interface de importação](evidence/import-capacity-15000.jpg) foi conferida em um workspace demonstrativo.

## Liberação na AWS — atualização documental

Na execução de 12/10 a conta ainda estava no sandbox. Em 13/10 o [pedido de produção](ses-pedido-producao.md) foi submetido e aprovado: a consulta registrou 50.000 destinatários por 24 horas e 14/s. HTTPS e assinatura SNS foram concluídos e um [teste ao proprietário](importacao-e-teste-20261013.md) teve entrega ao servidor de destino confirmada. Esses fatos não alteram o alcance sintético do teste de 15 mil nem autorizam campanhas.

O código local processa no máximo um envio SES por ciclo de dois segundos. Para 15 mil destinatários, cerca de 8h20 é uma estimativa idealizada (15.000 × 2 segundos), antes de rede, cota e interrupções; não é SLA ou desempenho medido. As pendências para campanhas da base estão no [estado consolidado](estado-do-projeto.md).
