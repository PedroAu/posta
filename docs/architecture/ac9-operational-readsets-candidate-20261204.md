# AC9 — contrato candidato de leituras autenticadas operacionais

Story [1.2](../stories/1.2.story.md), AC9. Análise @data-engineer sobre `500415c` e o [diagnóstico de processos separados](../qa/ac9-separated-processes-20261204.md) do @dev (`e68dbc1`). **Decisão pendente de @architect.** Nenhum caminho de produção foi trocado por este documento.

## Motivação e limite observado

Na fixture de 129 contatos, `queue.report` fez 4 reconstruções V2 em 2 chamadas, `intake.unsubscribe.inspect` fez 4 em 2, e `queue.control` fez 18 em 6. Os tempos são inclusivos, com instrumentação e fixture sem loader/peer produtivo. O ponto contado é `verifyMainCheckpointV2GatewayReadSet`, chamado por `inspectFreshnessJournal`. O teste não isola esse custo como causa exclusiva da latência. A Story 1.2 continua Draft e AC9 aberto.

O `inspectMainCheckpointV2IndexedHead` autentica journal e raiz global persistida, mas declara `snapshotVerified:false` e `readSetVerified:false`. `pageMainCheckpointV2ReadSet` já prova intervalo, presença/ausência, multiplicidade e igualdade com a linha física por índice e folha primária. Isso permite portar **apenas** consultas cujos efeitos e ausências sejam cobertos integralmente. O caminho atual de `queue.result` mostra o padrão de lote síncrono e prova de sessão; `queue.report`, descadastro, controle novo e cleanup ainda fazem auditoria física integral. Um cache de root entre `await` não é prova de linha nem de ausência.

## Conjuntos de leitura que precisam ser fechados

| Operação | Leitura atual | Provas requeridas antes de substituir auditoria integral |
| --- | --- | --- |
| `queue.report` | Sessão/usuário/tenant; existência de `entities` campanha; agregado de `posta_visible_jobs` e `job_feedback` | Sessão fresca e tenant/ator, campanha única; intervalo **completo** de `jobs` por tenant/campanha, cada job físico e visibilidade publicada derivada dos vínculos `campaign_schedule_staged_jobs`, staging, materialization, auditoria `cancel` e `campaign_queue_control_state`; status efetivo; feedback por cada ID com prova de presença ou ausência. O catálogo atual não tem índice `job_feedback.job`. |
| `intake.unsubscribe.inspect` | Busca por token em `posta_visible_jobs`, modo `smtp/ses/ses-test`, `LIMIT 2` | Índice secreto de token dos jobs; intervalo completo que preserva duplicatas até detectar >1; modo e ID/tenant da linha; para cada candidato, a mesma prova da view publicada, inclusive antijoin de `cancel` e controle de estado quando aplicável. Token não pode aparecer em resposta/log. Ausência de job não pode ser inferida de uma página incompleta. |
| `queue.control` nova | Sessão; operação prévia; campanha + status efetivo, controle, aprovação e tentativa incerta para `resume` | Prova distinta para replay existente (já há), depois conjunto de escrita: campanha, runtime/materialização, controle, aprovação/revisão, ausência global de `maintenance_send_attempts` incertas, e predicados de transição. A ausência global exige índice/catálogo próprio ou auditoria integral. A revalidação deve ocorrer na transação de mutação sob escopo FD6, não só no planejamento. |
| `automatic.cleanup` | Menor operação `cancel` pendente por `created_at,operation_id`; estado de campanha; até 128 jobs visíveis `cancelled` por `rowid` | Índice autenticado de ordem global por tenant/action/cleanup_done/created_at/operation_id; prova do primeiro/ausência; operação, campanha e status; intervalo de jobs e view com limite e cursor que preserve `rowid` e cardinalidade; revalidação na transação de mutação. A leitura não autenticada inicial só pode resultar em `idle` conservador, nunca iniciar cleanup. |

O SQL de `posta_visible_jobs` é uma **view**, não uma tabela autenticada independente: junta `jobs`, `campaign_schedule_staged_jobs` e `campaign_schedule_staging`, exige materialização com contagem, exclui auditoria `cancel` e reescreve status pelo controle da fila. Cobrir só `jobs`/token não prova o conjunto retornado. O índice `read_jobs_campaign_v1` existe; `read_jobs_token_v1` existe e oculta a chave. Não há `read_job_feedback_*` nem índice autenticado para a ausência global de tentativa incerta. A inclusão de índices muda o catálogo e a raiz V2; requer migração/fonte/pins/rebuild revisados, não uma edição isolada na lista de definições.

## Contrato de implementação proposto

1. @architect decidir por operação os schemas suportados e a nova versão de catálogo/índices. Falta de índice, versão parcial ou prova falha resulta em `503` ou caminho integral existente **sob a mesma exclusão**, nunca ausência/sucesso sintético. Em schema histórico 0017, preservar a auditoria física integral documentada.
2. Cada operação usa dispatch privado e síncrono, sem callback/SQL do chamador. Capturar o head indexado e construir prova de todas as linhas e ausências no mesmo snapshot SQLite, com fence/FD6 e verificação do usuário quando aplicável. Nenhum recibo ou página atravessa o FD7.
3. Manter `observeHead` entre as duas fases. Depois do `await`, iniciar nova transação, comparar version/position/commitment/snapshot e **recriar** prova de readset, sessão e predicados temporais. Mesmo `head` não justifica reutilizar a prova antes do `await`. Falha/UNKNOWN remoto continua `503` e `recoveryRequired` como hoje.
4. Nos controles e cleanup, consumir prova vinculada à decisão e à transação de escrita, com checagem de versões, captura de mudanças, journal e fence existentes. `UNCERTAIN` ou commit sem resposta não vira replay automático. O relatório e token público permanecem só leitura; token válido não vira inscrição de descadastro nem ACK.
5. Medir depois em fixture de processos separados e sob carga sintética, com contagem de reconstruções por operação, duração e monitor de event loop. Comparar com baseline de mesma topologia, múltiplas rodadas e sem profiler para estimativa de desempenho. Nenhum valor numérico vira SLA sem baseline revisada.

## Matriz mínima de negativos

- Root/journal/posição divergentes, `observeHead` desconhecido, fence revogado antes/depois de cada fase, sessão expirada entre fases e troca de ator/tenant: falha fechada.
- Índice ausente, página truncada/cursor omitido, multiplicidade >1 em unicidade, job duplicado por token, linha física divergente da folha, feedback ausente versus presente, modo inválido: sem resposta positiva não provada.
- Job staged não publicado, staging `building`/`blocked`, materialização divergente ou ausente, `cancel` posterior, controle de campanha `cancelled`: resultado idêntico ao SQL da view ou falha fechada.
- Controle simultâneo, aprovação invalidada, tentativa `uncertain` surgida, operação já registrada, resposta perdida, cleanup parcial de 128 e reinício: nenhuma segunda intenção/execução, contagem e status coerentes com journal.
- Guardar vetores sintéticos legados 0017/0018, limites de página e linhas numerosas; provar equivalência de resultado e que nenhuma otimização emite grant, ACK, `DeleteMessage` ou envio.

## Sequência segura

Revisar este contrato com @architect/@qa; implementar primeiro o readset de descadastro **só de inspeção** ou relatório após fechar a prova da view, depois controles/cleanup com decisão de escrita. Rodar testes dirigidos e todos os gates da story. Até lá, a auditoria integral atual é a guarda correta, e o limite AC9 continua explícito.
