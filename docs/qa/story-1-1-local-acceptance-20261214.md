# Posta · Aceite local da Story 1.1 em 14/12/2026

**Entrega em revisão. Produção e envio bloqueados.** O escopo é a [versão imutável, revisão e aprovação](../stories/1.1.story.md#acceptance-criteria). O proprietário pode conferir o conteúdo e o público que aprovou e entender por que uma aprovação perdeu a validade. Aprovar uma revisão não cria jobs. O agendamento real pertence à Story 1.2.

A [evidência de execução](story-1-1-local-acceptance-20261214.json) identifica a base Git, os comandos, os resultados e os hashes dos arquivos usados. Os ensaios usaram bancos temporários, ações de teste e contêineres sem rede externa. Não somar as suítes dirigidas à suíte geral, pois há sobreposição de casos.

## Critérios e evidências

| Critério | Verificação executada | Evidência principal |
| --- | --- | --- |
| AC1 · Revisão | Os testes comparam conteúdo congelado, remetente, finalidade, janela, hashes, checks, contagens e grupos do público. A consulta nominal exige o escopo da empresa. | [Inspeção e público](../../tests/campaign-approval-inspection.test.mjs) e [API](../../tests/campaign-approval-api.test.mjs) |
| AC2 · Vínculo | A aprovação referencia a revisão imutável que guarda os hashes de versão e audiência. O servidor grava ator e horário. Os testes cobrem normalização de offsets e limites inclusivo e exclusivo. | [Contrato](../../tests/campaign-approval-contract.test.mjs) e [modelo](../../server/migrations/0002-campaign-approval.mjs) |
| AC3 · Histórico | Alterar o conteúdo ou a audiência e depois reverter a alteração não reativa o vínculo. Na troca de versão, a auditoria verifica que somente a data e o motivo de invalidação mudaram nas linhas anteriores. | [Invalidação](../../tests/campaign-approvals.test.mjs) e [auditoria SQLite](../../tests/linux/verify-selected-revision.py) |
| AC4 · Fila | A fila real exige a aprovação vigente. A montagem é revertida se a janela expirar. Alterações relevantes ou vínculos adulterados impedem a execução. A simulação continua separada. | [Fila](../../tests/campaign-approval-queue.test.mjs) e [colisões de entidades](../../tests/campaign-entity-collision.test.mjs) |
| AC5 · Consentimento | Descadastro ou supressão posterior impede o processamento. Uma nova inscrição não autoriza o job da inscrição antiga. O adaptador controlado não recebe a mensagem bloqueada. | [Consentimento](../../tests/consent-queue-integration.test.mjs) e [guarda de envio](../../tests/campaign-approval-queue.test.mjs) |
| AC6 · API e CLI | A aplicação de teste retornou o mesmo histórico pelo HTTP e pela CLI, com o motivo `new_revision`. Outra empresa, outro ator, outra campanha, sessão expirada e ID inexistente foram recusados. | [Teste systemd](../../tests/linux/probe-selected-revision.py) e [guia de operação local](../cli-aprovacao-campanhas.md) |
| AC7 · Concorrência e recusas | Dois processos contra SQLite conservaram uma aprovação. Dois clientes CLI em paralelo com o mesmo UUID receberam o mesmo comprovante. Houve 409 para a versão antiga e para o mesmo UUID com outro pedido. Os testes de domínio cobrem campanha inelegível, janela inválida e aprovação vencida. | [Concorrência](../../tests/campaign-approval-rollback-concurrency.test.mjs), [domínio](../../tests/campaign-approvals.test.mjs) e [clientes](../../tests/linux/verify-selected-revision.py) |

## Correção da consulta histórica

Na base `cd56bb2`, a nova asserção da consulta à revisão substituída falhou. O supervisor e a verificação do recibo exigiam que o ID consultado fosse o da última escrita. A leitura agora usa o ID solicitado dentro da transação autenticada e mantém o filtro da campanha e do tenant do proprietário. A inspeção depende de confirmação da autoridade de teste. A autorização de escrita continua exclusiva da revisão recém-criada.

O ensaio consultou a versão anterior depois de gravar a nova revisão e conferiu o mesmo histórico após aprová-la. A versão antiga conservou seus hashes, ID da aprovação, ator e instante original. O pedido de aprovação obsoleto foi recusado antes de gastar o UUID da nova decisão. A conferência final encontrou exatamente uma revisão adicional, uma aprovação adicional, dois recibos, duas entradas encadeadas no journal, zero jobs e nenhum arquivo auxiliar do SQLite. O POST de envio recebeu 503.

## Recuperação por correção forward

O [ensaio atualizado](../../tests/forward-recovery-drill.test.mjs) aplica a [decisão do proprietário registrada na ADR-006](../architecture/decisions/ADR-006-recuperacao-forward.md). O checksum de `0002` não foi alterado. A versão `0003` sintética do primeiro caso existe apenas no catálogo temporário do teste.

1. O primeiro caso cria um job legado e outro já vinculado à aprovação. Manutenção, fila drenada e os dois controles de envio fechados são pré-condições para aplicar a correção. O teste confere origem, destino, tamanho, SHA-256, integridade, histórico de migrações e dados protegidos do backup `0002`.
2. Na cópia restaurada, uma falha induzida preserva a manutenção e desfaz a correção parcial. A reaplicação muda apenas o diagnóstico do job legado e acrescenta a versão de teste. A reabertura verifica integridade, chaves estrangeiras, vínculos, histórico, checksums anteriores e o novo registro. O leitor autenticado conserva o resultado. A [auditoria somente leitura](../../tests/approval-audit-readonly.test.mjs) cobre ainda escrita recusada, outra empresa e sessão expirada.
3. A aplicação reinicia na cópia corrigida, reconhece o vínculo válido e recusa a ausência de aprovação e o fim exato da janela. Uma edição em transação isolada invalida revisão e aprovação com `campaign_changed`. A transação é desfeita. O worker e o agendamento permanecem contidos, com zero chamadas ao adaptador e sem mudança nos jobs.
4. No segundo caso, uma chamada sintética já em andamento termina com resultado incerto. A manutenção impede novas escritas e repetição automática. Esse cenário usa o catálogo atual e é distinto do ensaio sobre `0002`. Nenhum provedor real foi chamado.

## Revisão e limites

- A revisão de arquitetura confirmou o escopo da leitura e a restrição do POST. O QA independente apontou que faltava um vínculo materializado na cópia restaurada e uma verificação após o reinício. Após a correção, o QA executou os dois testes de recuperação com sucesso e emitiu PASS local para AC1–7 e ADR-006, condicionado às verificações finais.
- Os cenários paralelos `v4-escaped` e `v4-ack-loss` passaram nesta rodada. A causa da falha intermitente de uma execução anterior continua desconhecida. A medição de desempenho para 15 mil contatos continua pendente antes de promover a solução.
- A aplicação instalada no ensaio usa o coordenador V4 de teste, com sessões sintéticas e autoridade volátil. O histórico nessa composição fica acessível depois da primeira revisão confirmada. O perfil de consulta somente leitura foi testado separadamente. O teste não qualifica o coordenador de escrita instalado, o login real, o reinício com autoridade persistente ou a exclusão de escritores no host.
- O [preflight AWS autorizado](post-p1-readonly-preflight-attempt-20261214.md) parou na identidade STS. Permanecem separados os [gates de operação](posta-post-p1-operational-gates-20261204.md), a migração V0, o backup externo, a recuperação no destino, os descadastros, a fila, a autorização para publicar e a decisão específica de envio. A preferência por novo login na futura migração não executa o corte.
