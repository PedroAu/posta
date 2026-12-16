# Posta | Implantar em produção e confirmar o primeiro envio interno

**Goal ativo · Atualizado em 16/12/2026 por solicitação de Pedro · Story 1.1**

## Objetivo vigente

Trabalhar exclusivamente no Posta até comprovar a entrega do primeiro teste interno em produção. Priorizar a liberação hoje e continuar sem teto de tokens, sem pausa por consumo semanal e sem prazo de expiração do projeto. Esta instrução substitui a parada em 27% do texto original do goal. Os limites da plataforma continuam aplicáveis.

Orion coordena quatro frentes em paralelo, com modelos adequados à complexidade de cada tarefa. A equipe deve concluir o motor e a recuperação, preparar a migração preservando o histórico, proteger os descadastros e eventos e validar a instalação. Corrigir as falhas de integração, obter revisão independente, fazer commit e push e implantar a mesma revisão aprovada pelo CI.

Preservar a instalação e os dados atuais até demonstrar recuperação e reversão. Antes da troca real, confirmar com Pedro a cópia identificada e a janela de pausa das gravações. Exigir nova senha, novo login e nova chave operacional. Invalidar os tokens antigos. Respeitar as autorizações vigentes e encerrar cada acesso temporário após o uso.

## Critério de conclusão

Após conferir a revisão instalada, os serviços, a aprovação do rascunho, a elegibilidade atual, os descadastros, as supressões e o processamento de eventos, executar uma única tentativa pelo Posta, de e para `pedro@rhcursos.com.br`. Manter as campanhas desativadas. Se o resultado for incerto, reconciliar a tentativa original sem reenviar.

Registrar separadamente a tentativa persistida, a aceitação pelo Amazon SES, o evento de entrega e a confirmação de recebimento de Pedro. Concluir somente com a entrega real e a confirmação do titular.

## Quatro frentes simultâneas

Orion integra a frente 4 e distribui as outras três entre subagentes. Cada arquivo compartilhado terá um responsável por vez. As prioridades abaixo refletem os resultados do laboratório em 16/12.

| Frente e responsável | Próxima entrega | Critério de aceite |
| --- | --- | --- |
| 1. Motor e recuperação · @dev · [1.1](stories/1.1.story.md) e [1.1.1](stories/1.1.1.story.md) | Ligar a [negociação fechada](qa/owner-revision-closed-20261216.json) à autoridade atual e à base identificada. Validar revisão e aprovação com login e recuperação após interrupção. | Confirmar cada operação uma vez. Demonstrar que repetição, reinício ou confirmação perdida não duplicam efeitos. |
| 2. Migração · @data-engineer · [1.1.2](stories/1.1.2.story.md) | Estender os testes de interrupção do processo de gravação para perda do controlador, da autoridade e do servidor. | Comprovar recuperação, reversão e preservação de contatos, consentimentos, supressões e fila. Demonstrar que senha, sessões e chave antigas não funcionam. |
| 3. Eventos e descadastros · @architect com @dev · [0.2](stories/0.2.story.md) e [0.2.1](stories/0.2.1.story.md) | Comprovar a recuperação de pedidos que receberam 503, mesmo sem nova tentativa. Ligar o veto ao transporte real. | Confirmar eventos só após gravação durável. Garantir que um aviso recebido antes da transmissão impeça o envio, inclusive após reinício. |
| 4. Instalação e aceite · Orion com @devops e @qa | Conferir o pacote e os serviços, conter gravações da instalação antiga e ensaiar a reversão. @devops executa commit, push e deploy. | Obter CI aprovado e revisão independente. Verificar a mesma revisão em execução no servidor e a saúde dos serviços. |

As stories 0.2 e 1.1.2 continuam em rascunho. @po revisa os contratos antes da implementação ainda bloqueada. A 0.2.1 admite o ensaio local do perfil fechado. @qa revisa resultados de outro responsável. @po, @devops e @qa usam as vagas que forem liberadas.

**Escolha de modelos.** Usar GPT-6 Luna com esforço baixo para conferência de listas e evidências, GPT-6.2 Sol com esforço médio para testes e implementação delimitada e GPT-6.3 Astra com esforço alto para concorrência, migração, recuperação e permissões críticas. Delegar somente os arquivos e a pergunta necessários. Reutilizar resultados com revisão e ambiente equivalentes. Centralizar a suíte integrada.

## Ordem de liberação

1. **Integração.** Atualizar checklists e listas de arquivos das stories. Executar lint, tipos, testes Node e Python, build e ensaios Linux. Registrar falhas e omissões. @devops publica a versão e confere o SHA remoto e o CI. @qa emite o parecer.
2. **Preparação da produção.** Confirmar a revisão, a origem dos dados, a cópia recuperável e a reversão. Commit, push e deploy foram solicitados. As autorizações temporárias anteriores de SSM e SES foram encerradas. Pedir apenas acessos ou operações adicionais necessários, com escopo, duração e limpeza.
3. **Implantação.** Conter gravações e envios da versão anterior antes da troca. Validar a migração e instalar a mesma revisão aprovada. Conferir a revisão no servidor, a saúde dos serviços, o login, as rotas de aprovação, o processamento de eventos e a recuperação. Manter campanhas desativadas.
4. **Teste único.** Confirmar aprovação do rascunho privado, remetente, destinatário, função de envio, consentimento, supressões e ausência de tentativa anterior. Executar somente pelo Posta. Interromper se faltar uma prova.
5. **Fechamento.** Informar revisão implantada, horários e evidências de cada etapa da entrega. Se houver bloqueio, indicar responsável, ação necessária e estado seguro para retomada.

O objetivo exclui disparos para a base, agendamentos, automações, relatórios avançados e expansão SaaS.

## Histórico da ativação inicial

A branch privada [codex/posta-resume-20261210](https://github.com/PedroAu/posta/tree/codex/posta-resume-20261210) e a integração local estavam em [a57e141](https://github.com/PedroAu/posta/commit/a57e1413278b73e79a7c6cbe2e355a3bbfbf6a7f). O [CI 49576135674](https://github.com/PedroAu/posta/actions/runs/49576135674) falhou. Lint, tipos, build, denylist, Python e Node comum passaram.

| Bloqueio | Evidência | Próxima verificação |
| --- | --- | --- |
| Node administrativo | [Etapa 0016](https://github.com/PedroAu/posta/actions/runs/49576135674/job/152654579929) perdeu o contexto do coordenador em `tests/stage-batch-fastpath-v2.test.mjs:33`. | Reproduzir o caso isolado e sob carga. Identificar o ponto de perda e comprovar a recuperação sem duplicar jobs. |
| Node release | [O grupo](https://github.com/PedroAu/posta/actions/runs/49576135674/job/152654580238) registrou falhas nos casos de aprovação E2 e de expiração da autorização de escrita. Foi cancelado após cerca de 20 minutos. | Reproduzir as falhas com os mesmos recursos do CI. Separar erros funcionais do tempo de execução. Dividir os ensaios se necessário, sem retirar casos ou flexibilizar verificações de produção. |
| Instalação e envio | A [EC2 confirmou a chamada nativa](qa/posta-ec2-compat-20261215.json) em serviço temporário. O [perfil fechado](qa/posta-supervisor-ses-20261215.md) iniciou em Linux isolado, mas as rotas de revisão e aprovação responderam 503 e o teste respondeu 403. | Verificar o perfil completo com o remetente conectado, sob a identidade dos serviços reais. Preservar a instalação atual até comprovar recuperação. |
| Dados e elegibilidade | A [restauração isolada](qa/posta-restauracao-isolada-20261214.md) cobre a cópia de 14/12 às 03h04. A [consulta do SES](qa/posta-ses-observacao-20261215.json) não encontrou supressão em 15/12 às 10h55. | Validar a origem atual, a recuperação e as permissões. Conferir novamente a elegibilidade imediatamente antes do teste. |

## Registro de execução em 15/12 · Horário de Brasília

Os percentuais e as pausas abaixo registram decisões anteriores. Nenhum percentual condiciona a execução vigente.

| Hora | Uso semanal | Resultado e condição de retomada |
| --- | --- | --- |
| 15h44 | 8% | Goal ativo sem teto de tokens. Parada em 27% do uso semanal total. |
| 16h03 | 11% | [d43796b](https://github.com/PedroAu/posta/commit/d43796b7ed1f9160ac25b1477b3abb5a4ef8cdbf) publicado na branch privada. Node local com 2.284 aprovações e 255 omissões. Python com 811 aprovações e 213 omissões. |
| 16h10 | 12% | [CI do primeiro lote](https://github.com/PedroAu/posta/actions/runs/49622372458) aprovou a etapa 0016 e os quatro grupos de recibos. O grupo de release falhou em sete cenários de consentimento por divergência do diretório temporário dos processos. |
| 16h12 | 12% | @qa aceitou o escopo local da reativação, do veto após queda e do candidato isolado do remetente. @po manteve as stories 0.2 e 1.1.2 em rascunho. Liberou o plano de conversão da amostra exata e a prova local do início de transporte. |
| 16h13 | 12% | Segundo lote local com 2.285 testes Node aprovados e 255 omitidos. Python com 814 aprovações e 215 omissões. Após a correção de TMPDIR, os 19 casos focais do Linux passaram sem omissões. A unidade do remetente iniciou sob systemd com coordenador sintético. Sem deploy ou envio. |
| 16h15 | 12% | [83eeec0](https://github.com/PedroAu/posta/commit/83eeec08eada80afb64426b1d89f17af8a052793) publicado. |
| 16h26 | 13% | O [CI](https://github.com/PedroAu/posta/actions/runs/49624729984) aprovou todos os grupos Node e falhou no diagnóstico Python de duas rodadas. A correção passou nos dois casos locais. O login funcionou no clone da amostra convertida. O ensaio Unix identificou envio tardio após queda do supervisor e testou contenção local. Continuam pendentes a proteção operacional dos eventos e a seleção segura da origem. |
| 16h29 | 14% | Terceiro lote com lint, tipos, build, denylist, actionlint e distribuição de 391 arquivos conferidos. Node local com 2.293 aprovações e 264 omissões. Python com 819 aprovações e 215 omissões. Dezessete verificações de migração e contenção passaram no Linux sem rede. O texto privado passou pela renderização em memória com dados de apresentação simulados, endereço único e limite de uma mensagem. Não houve gravação do rascunho, validação do contato real ou envio. |
| 16h30 | 14% | [06c04c0](https://github.com/PedroAu/posta/commit/06c04c0766eb1d6f41d599d34295a77fcff6f389) publicado. A [validação no GitHub](https://github.com/PedroAu/posta/actions/runs/49628116890) passou na suíte Python após a correção do diagnóstico FD7. |
| 16h37 | 15% | Conta, função, EC2 e SSM conferidos por leitura. O resumo IAM foi negado. A leitura das 12 políticas inline mediu 9.723 caracteres compactos. Os dois modelos temporários cabem sequencialmente na folga estimada de 517. Pedido de [inspeção de metadados](qa/post-p1-host-metadata-package-20261215.md) separado da troca da base. |
| 16h41 | 15% | Quarto lote local com lint, tipos, build, denylist e actionlint aprovados. Node com 2.296 aprovações e 264 omissões. Python com 823 aprovações e 215 omissões. Três testes da conferência da migração passaram também no Linux. QA aceitou os ensaios de recibo, coordenador e recuperação FD6 dentro dos limites documentados. Nenhuma seleção de produção. |
| 16h43 | 15% | [3ce40f2](https://github.com/PedroAu/posta/commit/3ce40f216d9e1e91fd8357d4fb7834fda826a234) publicado na branch de integração. O [CI](https://github.com/PedroAu/posta/actions/runs/49630542715) iniciou na revisão publicada. |
| 16h46 | 15% | [CI de 06c04c0](https://github.com/PedroAu/posta/actions/runs/49628116890) concluído com todos os grupos e resumo aprovados. O ensaio Linux do remetente privado comprovou correspondência entre o trabalho e a chamada simulada. |
| 16h53 | 16% | O fluxo HTTP de revisão, aprovação e teste único passou com FD7 e diário compartilhado no Linux. Suíte 47/47 e controles de validade da aprovação 2/2. O texto privado foi conferido em memória com dados sintéticos, sem persistência ou transporte. Nova reversão sintética impediu ignorar efeitos posteriores. Lint, tipos, build, denylist e actionlint passaram. Suíte Node local durante a integração com 2.299 aprovações e 278 omissões. Python com 825 aprovações e 215 omissões. Os dois testes finais de expiração foram executados separadamente no Linux. |
| 16h55 | 16% | O QA identificou uma corrida entre o fork e a segunda mensagem do supervisor. Após a barreira pós-exec, a conferência independente aceitou o recorte. A repetição do par FD6 passou 7/7 sem concessão de runtime. A operação AWS temporária permanece sem execução. |
| 16h57 | 17% | [4230c99](https://github.com/PedroAu/posta/commit/4230c9919b5f13f97615fb2e441d4e91d1b9a8b3) publicado na integração. Uma consulta a /api/health retornou 200, JSON com ok verdadeiro e TLS validado pelo sistema. O cliente Python não validou a cadeia. A consulta com curl do sistema manteve a validação habilitada. O endpoint não identifica a revisão. |
| 16h59 | 17% | O [CI de 3ce40f2](https://github.com/PedroAu/posta/actions/runs/49630542715) passou em todos os grupos. O de [4230c99](https://github.com/PedroAu/posta/actions/runs/49633473688) recusou o diagnóstico FD7 por divergência do hash do coordenador. O ensaio de instalação V4 completo continua sem aprovação ou envio. |
| 17h01 | 17% | Conferidos os dois arquivos instrumentados. Com o pin corrigido passaram os três testes de diagnóstico Python no Linux, incluindo a rejeição de fonte divergente. Dois testes multiplataforma agora antecipam essa verificação. |
| 17h06 | 18% | Sexto lote local. Node com 2.303 aprovações e 281 omissões. Python com 825 aprovações e 215 omissões. Lint, tipos, build, denylist, actionlint e a partição de 397 arquivos passaram. A prova dos cinco processos usou LoadCredential e ProtectSystem estrito sob systemd, 4/4 e nenhuma concessão. A recuperação confirmou a tentativa original após revogação e duas quedas, sem repetir efeitos. O QA aceitou o escopo de laboratório. |
| 17h07 | 18% | [b9ae0fa](https://github.com/PedroAu/posta/commit/b9ae0fa1d197540a313828337a119c05e3d54170) publicado na integração. O [CI](https://github.com/PedroAu/posta/actions/runs/49635580643) validou a correção Python. |
| 17h14 | 18% | A [prova V6](qa/owner-v6-closed-20261215.json) passou nos 13 cenários com o remetente inerte. V4 manteve revisão e aprovação fechadas e V5 recusou as quatro concessões de execução. Corrigida a segunda reserva com outro rascunho após um aceite simulado. QA independente aceitou a publicação na integração. A simulação em memória com assunto e texto do rascunho privado e um único destinatário passou, sem consulta de contatos reais ou transporte. A inspeção de metadados da EC2 depende de autorização específica. |
| 17h16 | 19% | Sétimo lote local. Node com 2.303 aprovações e 281 omissões. Python com 825 aprovações e 215 omissões. No Linux passaram os 50 casos do fluxo do proprietário e a prova com uma chamada simulada no serviço privado. A versão final do teste entre processos passou também separadamente no Linux e no macOS. Lint, tipos, build, denylist e actionlint passaram. Sem deploy ou tentativa real. |
| 17h17 | 19% | [83b7061](https://github.com/PedroAu/posta/commit/83b706167bdbc160a96c92f78e1296c96264d0b6) publicado. Sete arquivos conferidos localmente e revisão remota confirmada. |
| 17h23 | 19% | O [CI de b9ae0fa](https://github.com/PedroAu/posta/actions/runs/49635580643) passou nas 14 verificações. O operador privado da inspeção passou em 24 cenários simulados incluindo omissões no relatório e falha na exclusão do documento. |
| 17h24 | 19% | [Inspeção autorizada na EC2](qa/post-p1-host-observation-20261215.md) executada uma vez. A base está aberta pelo processo Node no aplicativo anterior. A observação foi parcial. O SSM recusou a exclusão da versão individual. A remoção da permissão foi confirmada. |
| 17h30 | 19% | O Caddy separou as rotas públicas no ensaio. A retirada do aplicativo agora verifica continuidade do processo. As cinco contraprovas falharam antes e passaram depois. QA aceitou a conferência de continuidade durante a retirada para publicação na integração. |
| 17h30 | 19% | As 14 verificações do [CI de 83b7061](https://github.com/PedroAu/posta/actions/runs/49637611918) passaram. A rota pública de saúde retornou HTTP 200 e ok verdadeiro com certificado validado. Essa rota não identifica a revisão em execução. |
| 17h33 | 19% | Oitavo lote local. Node com 2.303 aprovações e 281 omissões. Python com 828 aprovações e 215 omissões. Lint, tipos, build, denylist e actionlint passaram. Sem nova intervenção na EC2, migração, deploy ou envio. |
| 17h34 | 19% | O oitavo lote [e335c67](https://github.com/PedroAu/posta/commit/e335c673316c547333bf83dfe6622e1c7beae763) chegou à integração. |
| 17h41 | 20% | [Limpeza concluída](qa/post-p1-host-observation-20261215.md). Após aprovação específica, confirmadas a exclusão do documento pelo nome e a retirada da permissão separada. |
| 17h49 | 20% | O [CI de e335c67](https://github.com/PedroAu/posta/actions/runs/49641061474) passou nas 14 verificações. |
| 18h00 | 21% | Consulta autenticada ao histórico local de teste com 18 migrações e evento sintético em Linux isolado. Sem solicitação ao SES. |
| Após 18h00 | 22% | Pausa solicitada pelo titular. Lote I local em revisão, sem mudança de instalação. |

## Registro de execução em 16/12 · Horário de Brasília

| Hora | Uso semanal | Resultado e condição de retomada |
| --- | --- | --- |
| 09h32 | 22% | Pedro reativou o goal. Mantida a parada em 27%. Integração local em e335c67 com as mudanças do lote I preservadas. |
| 09h35 | 23% | Confirmado e335c67 no remoto e CI verde. Em Linux/systemd, a sessão resistiu à ausência das tabelas. Com histórico completo, 200 repetível para o job sintético e 401 após revogação. Aprovação 503 e teste 403. |
| 09h38 | 23% | Pedro aceitou [planejar a verificação de integridade a partir de uma cópia conferida](architecture/decisao-linhagem-v0-20261216.md). Escolha da cópia e janela pendentes. QA confirmou 41/41 testes V0 e aprovou a consulta para integração. A [decisão sobre veto](architecture/decisao-transporte-veto-20261216.md) identifica o remetente como responsável pela primeira escrita sob exclusão. |
| 09h40 | 23% | Lote I. A suíte Node passou com 2.304 aprovações e 294 omissões. Python passou com 828 aprovações e 215 omissões. Após acrescentar a consulta à CLI, o foco de CLI e API passou em 14/14. Linux isolado passou em 71/71 casos do motor e 3/3 diagnósticos. Lint, tipos, build, denylist, actionlint e conferência do diff passaram. Sem migração real, deploy ou envio. |
| 09h42 | 23% | A integração privada recebeu os 32 arquivos conferidos do lote I, [e716114](https://github.com/PedroAu/posta/commit/e716114847160fd1baa78266744b183d9f13dff8). SHA remoto confirmado. |
| 09h48 | 24% | No par de consulta isolado, a revisão sintética aprovada antes do selo foi lida duas vezes pelo titular. Tentativas de nova revisão e aprovação em 503, envio em 403. O teste de trava sobreviveu à perda do supervisor e demonstrou o risco de uma cópia residual. |
| 09h49 | 24% | [O CI do lote I](https://github.com/PedroAu/posta/actions/runs/49799127236/job/153426362219) encontrou recusa anterior ao ponto esperado no caso de alteração do catálogo de recibos. Reprodução local confirmada. |
| 09h54 | 24% | Grupo de publicação corrigido com 8/8 aprovações Linux. Cobertura das recusas antes e depois da abertura, incluindo a verificação direta do agendamento. Regressão do perfil comum de login excedeu 20 segundos na primeira partida em paralelo e passou em execução separada no mesmo limite. Causa do atraso em aberto. QA aprovou o delta para integração. |
| 09h55 | 24% | Lote J. Node com 2.305 aprovações e 300 omissões. Python com 828 aprovações e 215 omissões. Foco Linux de consulta, relatórios, trava e hashes com 23 aprovações e uma medição opcional omitida. Três diagnósticos Linux aprovados. Lint, tipos, build, denylist, actionlint e diff passaram. A primeira geração da Story 1.1.2 está sendo ensaiada separadamente. Sem AWS, deploy ou envio. |
| 09h56 | 25% | [820ce8f](https://github.com/PedroAu/posta/commit/820ce8ff6f2347a479e2d7e4298f76e4c1eea85f) publicado e conferido no remoto. [CI de acompanhamento](https://github.com/PedroAu/posta/actions/runs/49801763860) iniciado. |
| 10h02 | 25% | O [ensaio de primeira geração](stories/1.1.2.story.md) passou 3/3 no Linux sem rede. Inclui recuperação no mesmo arquivo após saída do escritor, projeção em outro processo e competição por uma única reserva. O resultado é apenas uma candidata de laboratório, sem autorização de produção. |
| 10h04 | 25% | O grupo stage-batch de 820ce8f passou no GitHub. CI global em andamento. Lote K local com 2.308 aprovações Node e 300 omissões. Validação final V0 com 44/44, Linux isolado com 3/3 e nenhuma omissão nesses dois grupos. Lint, tipos, build, denylist, actionlint e diff passaram. Nenhuma alteração no Python. Sem autorização ou seleção de uma origem real. |
| 10h05 | 25% | Lote K publicado na integração privada. Confirmado [9e79423](https://github.com/PedroAu/posta/commit/9e79423eeb65b62a91b9a725bcde623c8862bab1) no remoto. |
| 10h10 | 25% | [CI do lote J](https://github.com/PedroAu/posta/actions/runs/49801763860) concluído com 14/14 aprovações. |
| 10h12 | 26% | [Lote L](stories/0.2.story.md). A conferência de duas entradas sintéticas recusou as 15 alterações. Confirmada a incompatibilidade dos dois catálogos propostos para 0019. Nenhuma mudança na migração ou no verificador operacional. |
| 10h15 | 26% | Pedro aprovou aviso e repetição manual no descadastro sem confirmação e as diretrizes de planejamento para as evidências. Os [testes do perfil fechado](stories/0.2.1.story.md) passaram 39/39 em Linux isolado. QA independente aprovou os dois recortes para integração. |
| 10h17 | 26% | Doze testes de empacotamento passaram. No Chromium local com largura de 360 px, duas ações manuais produziram dois POSTs vazios ao receptor experimental, ambos em 503. A segunda requisição não transmitiu Referer. Sem token no HTML ou repetição durante a observação de 1,1 s após cada resposta. |
| 10h20 | 26% | [CI do lote K](https://github.com/PedroAu/posta/actions/runs/49803529954) aprovado em 14/14. Lote L local com 2.324 aprovações, 300 omissões e zero falhas no Node após o ajuste HTTP. Lint, tipos, build, denylist, actionlint e diff passaram. Sem alteração de infraestrutura, deploy ou envio. |
| 10h21 | 26% | Publicado [cf573c1](https://github.com/PedroAu/posta/commit/cf573c148aa2e6c92555f067b6969c62205a310d). O aviso de descadastro mantém o HTTP 503. As verificações de cobertura usam dados sintéticos. |
| 10h23 | 27% | Pausa pela regra anterior. Sete casos novos de transporte ficaram locais e as suítes em andamento. |

## Retomada em 16/12 sem parada por consumo

Pedro reativou o goal e retirou os limites de consumo do projeto. Na retomada, conferidos os resultados finais do [lote M](stories/0.2.1.story.md). O Node passou com 2.324 aprovações e 307 omissões. O Python passou com 828 aprovações e 215 omissões. Os testes do transporte Unix passaram em 12/12 com cada um dos dois usuários Linux. A contenção do canal real ainda precisa ser demonstrada. Nenhum deploy ou envio ocorreu nesta etapa.

- **10h36.** [Lote M publicado](https://github.com/PedroAu/posta/commit/69026d80cecab4b5738040f07f1a421ece2182f0). Conferidos os quatro arquivos e o SHA da integração. O [CI anterior de cf573c1](https://github.com/PedroAu/posta/actions/runs/49806546187) passou em 14/14.
- **10h45.** Lote N com 25/25 casos de [transporte](stories/0.2.1.story.md) em Linux isolado por usuário, UID 1001 e UID 0. A requisição assinada pelo SDK com credenciais sintéticas chegou ao observador TLS local nos casos previstos. Nenhum contato com a AWS. A aplicação produtiva ainda usa o transporte assíncrono anterior.
- **10h49.** [CI de 69026d8](https://github.com/PedroAu/posta/actions/runs/49809486290) aprovado em 14/14. Na nova [matriz de recuperação](stories/1.1.2.story.md), a passagem por descritor somente de leitura resolveu a espera do processo de teste no grupo dirigido, com 5/5 aprovações. QA aprovou os dois recortes para o laboratório. A suíte Python passou com 828 aprovações e 215 omissões. Lint aprovado com seis informes. Tipos, build, denylist, actionlint e diff passaram.
- **10h55.** Suíte Node do lote N após a correção da cópia com 2.342 aprovações, 320 omissões e zero falhas. Em Linux sem rede, a matriz AC4 corrigida passou 21/21 com UID 1001. A bateria de transporte com o identificador sintético final passou 25/25 em cada perfil. A [arquitetura da escrita do titular](architecture/posta-aprovacao-escrita-v6-20261216.md) aprovou a implementação fechada nos componentes operacionais. Continuam bloqueadas a migração real, a ativação da instalação e a tentativa pelo SES.
- **10h56.** [Lote N publicado](https://github.com/PedroAu/posta/commit/5c80ab4c55002695deb619a3656f39387a45f23e) na integração privada.
- **11h08.** [Lote O](stories/1.1.story.md#1612--lote-o--catálogo-e-negociação-fechada-da-revisão-do-titular) com 22/22 testes de catálogo e escopo em Linux e 22/22 cenários de supervisor sob systemd. A revisão independente identificou e confirmou a correção de um e-mail em formato binário aceito pelo catálogo. Python com 836 aprovações e 215 omissões. Lint com seis informes, tipos, build, denylist, actionlint e diff aprovados. A negociação permanece fechada, sem ativação ou envio.
- **11h12.** O [CI do lote N](https://github.com/PedroAu/posta/actions/runs/49813283773) passou em 14/14. A suíte Node local do lote O terminou com 2.363 aprovações, 321 omissões e zero falhas. O checklist de liberação foi atualizado para retirar a verificação de consumo semanal, inclusive antes do teste interno.
