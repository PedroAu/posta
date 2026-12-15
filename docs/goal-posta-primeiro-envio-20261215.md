# Posta | Primeiro envio interno em produção

**Execução autorizada e reiniciada em 15/12/2026.** Pedro incluiu commit, push e deploy. As campanhas permanecem desativadas.

## Objetivo

Fazer uma única tentativa de envio pelo Posta em produção, de e para `pedro@rhcursos.com.br`, com o rascunho aprovado e as campanhas desativadas. Registrar a tentativa no Posta, a aceitação pelo SES e a confirmação de recebimento do proprietário. A meta é concluir hoje, condicionada às provas e autorizações de produção.

## Ponto de partida

Na [verificação da EC2](qa/posta-ec2-supervisor-20261215.json), o serviço atual estava ativo e os cinco novos serviços estavam ausentes do systemd. A [correção do supervisor](qa/posta-supervisor-pos-ec2-20261215.json) passou em Linux isolado. A [consulta individual ao SES](qa/posta-ses-observacao-20261215.json) constatou ausência de supressão às 10h55. A permissão temporária já foi removida. A [restauração isolada](qa/posta-restauracao-isolada-20261214.md) cobre a cópia de 14/12 às 03h04.

## Quatro frentes simultâneas

Orion coordena a frente 4 e integra os resultados de três subagentes simultâneos. Cada frente trabalha em arquivos distintos. Orion define um único responsável por arquivo compartilhado antes de qualquer alteração.

| Frente | Responsável e escopo | Entrega verificável |
| --- | --- | --- |
| 1. Envio único | @dev nas [1.1](stories/1.1.story.md) e [1.1.1](stories/1.1.1.story.md). Integrar rascunho, aprovação, remetente isolado e registro da tentativa. Tratar interrupção e recuperação. | Teste pelo Posta com uma chamada simulada, nenhuma duplicação após falha e bloqueio de nova tentativa se o resultado for incerto. |
| 2. Dados | @data-engineer na [1.1.2](stories/1.1.2.story.md). Mapear a base atual para a nova versão, preparar migração e recuperação, preservar contatos, consentimentos e supressões. Prever novo login e nova chave conforme decisão de Pedro. | Plano verificável e comparação em cópia isolada. Conferir origem atual, divergências e recuperação antes da troca. |
| 3. Eventos e descadastros | @architect define as regras das [0.2](stories/0.2.story.md) e [0.2.1](stories/0.2.1.story.md). @dev implementa as partes liberadas. Coordenar com a frente 1 a trava entre envio e alterações de consentimento. | Processar descadastros, devoluções e reclamações sem duplicação. Só confirmar um evento após gravá-lo. Provar que um bloqueio prevalece sobre o envio. |
| 4. Instalação e aceite | Orion coordena a preparação. @devops responde pelo pacote dos cinco serviços, permissões mínimas, ativação e reversão. @qa revisa evidências de forma independente. | Validar a correção na EC2 com a identidade do serviço, conferir a instalação, testar login, recuperação e integração SES. Registrar decisão de liberar ou bloquear e o motivo. |

As frentes começam juntas pela parte já permitida. Para 0.2 e 1.1.2, ainda em rascunho, @po avalia os critérios pendentes antes da implementação do escopo bloqueado. Enquanto isso avançam os contratos, a preparação dos ensaios e a parte local liberada da 0.2.1. @po, @devops e @qa usam as vagas liberadas pelos primeiros subagentes. Quem implementou uma mudança não dá o aceite independente dela.

## Modelos e limites de execução

| Complexidade | Modelo e esforço | Aplicação |
| --- | --- | --- |
| Baixa | GPT-6 Luna, baixo | Conferir listas, resultados, hashes e documentação. |
| Média | GPT-6.2 Sol, médio | Implementação delimitada, testes, integração e empacotamento. |
| Alta | GPT-6.3 Astra, alto | Resolver conflitos de concorrência, migração com risco de perda, permissões críticas e falhas de recuperação. |

O goal recriado tem teto de **400.000 tokens**. A conta registrou 7% de consumo semanal no início. A margem autorizada de 20 pontos percentuais corresponde a uma parada em **27% de consumo semanal total**, incluindo outros projetos. Conferir o uso antes e depois de lotes e operações externas e a cada 50.000 tokens quando possível. Ao detectar 27%, encerrar novas ações, interromper as frentes e concluir apenas a limpeza necessária. A verificação é periódica e o consumo entre consultas pode ultrapassar a referência. Não ampliar o teto automaticamente.

Cada delegação recebe apenas sua story, os arquivos necessários e o resultado esperado. Reaproveitar evidências com hashes válidos, rodar testes dirigidos por frente e centralizar a suíte integrada. Escalar o modelo apenas diante de risco ou dúvida concreta.

## Ordem de liberação

1. Integrar as quatro entregas, atualizar checklists e arquivos das stories e executar lint, tipos, testes, build e ensaios Linux pertinentes. @qa confere os resultados e as pendências.
2. Apresentar a Pedro as operações externas ainda sem autorização, seus efeitos e reversão. Commit, push e deploy foram solicitados. Não presumir que a aprovação permite ampliar acessos IAM ou descartar dados. A consulta temporária de supressão e a verificação única da EC2 já foram encerradas.
3. Registrar a versão validada em commit, publicar via @devops no repositório do Posta e conferir o SHA remoto e o CI. Após as autorizações aplicáveis, validar a correção na EC2, preservar a versão atual, conter gravações e envios antigos, confirmar a origem e uma cópia recuperável e validar a migração e os serviços. Implantar o mesmo commit aprovado, validar a revisão em execução, a saúde do serviço e a reversão. Manter campanhas desativadas.
4. Revalidar a sessão, o remetente, o destinatário, o consentimento, as supressões e o rascunho. Só executar o teste único previamente autorizado quando todas as condições forem satisfeitas.
5. Separar aceitação pelo SES, evento de entrega e confirmação do proprietário. Se o resultado for incerto, reconciliar sem reenviar. Se faltar uma prova, indicar o bloqueio, o responsável e a próxima ação.

Agendamento de campanhas, relatórios avançados, automações e SaaS permanecem fora do escopo. O teste interno não libera disparos para a base.
