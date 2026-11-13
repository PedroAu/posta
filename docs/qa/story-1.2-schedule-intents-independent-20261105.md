# Story 1.2 — QA independente das intenções de agendamento

**Data:** 2026-11-05  
**Resultado:** CONCERNS / sem liberação operacional.  
**Escopo:** código e fixtures SQLite sintéticas; sem rede, provedor, AWS ou banco operacional. As intenções estão em `pending_safety_gate` e não são consumidas por scheduler ou worker.

**Continuação local em 07/11/2026:** a listagem também sinaliza `audit_inconsistent` quando uma materialização diverge de tenant, campanha, revisão ou provedor, tem contagem inválida, aparece junto de cancelamento, ou quando uma tentativa possui escopo divergente. Isso impede o painel de apresentar esses casos como intenção normalmente pendente ou cancelada. Os casos exercitados são adulterações sintéticas de catálogo; a verificação da listagem não prova integridade da fila, autoridade compartilhada, fencing ou execução automática.

A mesma verificação passou a ser exigida no cancelamento, na criação e na materialização interna. Antes de criar outra intenção, o código confere inclusive as intenções canceladas da campanha; um histórico contraditório impede a operação e exige reconciliação. Os testes usam dados sintéticos e não demonstram que escritores externos estejam cercados.

Em 07/11, os testes de duas composições passaram, mas a inspeção confirmou que `tick` não consome intenções de agendamento real. Esses testes verificam apenas essa ausência de consumo: não demonstram que uma composição observou a falta de autoridade, registrou uma tentativa ou impediu outra composição de retomá-la. A materialização existe como entrada interna, sem invocação automática. O scheduler real e sua coordenação durável entre composições continuam pendentes.

**Esclarecimento de 08/11:** os dois jobs mencionados na reprodução abaixo correspondem aos dois contatos distintos da fixture, com um único registro de materialização. Essa reprodução demonstra continuação por outra composição depois da negativa de autoridade, sem registro compartilhado dessa negativa; ela não prova duplicação de jobs, destinatários ou materializações. O teste agora verifica explicitamente essas contagens. A lacuna de autoridade e fencing permanece aberta.

**Reprodução adicional local, 07/11/2026:** duas composições V2 com conexões SQLite distintas ao mesmo arquivo receberam a mesma intenção vencida. A primeira chamada interna recusou materializar por ausência de autoridade e não gravou tentativa automática; a segunda, com guardas simuladas independentes permissivas, materializou dois jobs. Não houve chamada ao provedor. O teste `diagnóstico: perda de autoridade não registra tentativa para segunda conexão` registra o comportamento atual como lacuna, não como aprovação. Não demonstra fencing nem concorrência na AWS. Registrar a falha apenas no banco depois da perda da autoridade não resolve o problema: a escrita também precisaria de exclusão e durabilidade verificáveis, inclusive contra um processo antigo. A resolução exige protocolo de reserva/resultado e reconciliação sob autoridade compartilhada, antes de habilitar scheduler real ou envio.

**Precisão e repetição, 09/11/2026:** os dois jobs da reprodução são de dois destinatários distintos, em uma única materialização; o cenário não demonstrou jobs duplicados nem duas materializações. O teste agora repete a chamada após a materialização concluída e verifica resultado idempotente, mantendo dois jobs e uma materialização. Execução dirigida com Node 22.23.3: 1/1 passou. Essa idempotência posterior não corrige a lacuna: a segunda composição ainda prossegue sem observar a falha de autoridade da primeira. Nenhuma autoridade compartilhada, fencing ou comportamento de produção foi comprovado.

Na continuação, foi reproduzido que a chamada interna de materialização aceitava uma intenção com tentativa automática persistida e sem materialização, apesar de sua listagem indicar reconciliação pendente. A transação agora recusa essa chamada nesse estado; se a materialização já estiver registrada, mantém a consulta idempotente existente. A correção impede a criação indevida nesse caminho, mas ainda não implementa reconciliação ou um scheduler autorizado a reivindicar e concluir tentativas.

Também foi reproduzido que o envio real manual da mesma campanha contornava a tentativa persistida. O enfileiramento agora recusa essa rota na presença de qualquer tentativa automática registrada para a campanha, inclusive se a intenção foi cancelada depois, pois isso não prova que o trabalho anterior deixou de executar. A proteção é conservadora: não há ainda resolução auditada que desbloqueie a campanha, e a suíte usa autoridade e provedor simulados.

Outra fixture reproduziu que, após cancelar a intenção com tentativa pendente, uma nova intenção para a mesma campanha ainda podia ser materializada. A mesma verificação agora cobre essa materialização; um marcador anterior de materialização continua consultável idempotentemente. Esse bloqueio não implementa a reconciliação e não prova que um processo antigo ou não cooperante esteja contido.

A listagem informa separadamente se existe tentativa registrada no escopo da campanha, inclusive quando a intenção aparece como cancelada, e o painel explica que criar outra fila está bloqueado e que é preciso verificar a fila existente. Quando a tabela de tentativas não está disponível, a listagem a sinaliza como indisponível, sem presumir ausência. A indicação é uma consulta local e não comprova contenção nem oferece reconciliação da tentativa.

O avaliador interno de agendamentos também passou a distinguir tentativa que exige reconciliação, materialização registrada, histórico inconsistente e tabelas necessárias ausentes. Antes, podia indicar apenas a necessidade de guardas apesar de já haver uma tentativa. Os testes usam banco sintético; o avaliador não está conectado ao scheduler operacional, não libera materialização e não resolve a falha entre composições descrita acima.

## Achados

1. **Catálogo alterado aceito (HIGH na verificação de integridade).** Em Node 22.23.3, criei os schemas 0001–0005 em SQLite `:memory:` e, com `PRAGMA writable_schema=ON`, acrescentei os bytes `00 65 76 69 6c` à definição de `campaign_schedule_intents` em `sqlite_master`. O teste SQL de bytes confirmou o sufixo `006576696C`, mas `0005.validateSchema(db)` retornou sucesso. O driver converte a coluna para string JS truncada em NUL e o comparador de catálogo usa essa string. O cenário exige SQL privilegiado ou corrupção de arquivo; não demonstra acesso HTTP ou bypass de autorização. **Recomendação:** validar tipo, bytes completos e UTF-8 estrito dos campos do catálogo antes de tokenizar, como no schema gerenciado do spool, e testar em cópia/reabertura sem mudar checksums históricos silenciosamente.

2. **Intenção sem auditoria pode ser tratada como repetição válida (MEDIUM, integridade de dados).** Com `foreign_keys=OFF` e `recursive_triggers=OFF`, inseri diretamente uma intenção cujo tenant, campanha, ator, revisão e datas eram válidos. O schema aceitou a linha sem `campaign_schedule_audit` de criação. Uma chamada posterior a `createRealScheduleIntent` com os mesmos parâmetros retornou a linha como idempotente; a tentativa de cancelamento falhou em `Escopo de auditoria inválido`, deixando uma intenção ativa sem o evento de criação. A inserção direta exige acesso SQL privilegiado ou estado inconsistente e não foi reproduzida pela API normal, que grava intenção e auditoria na mesma transação. **Recomendação:** bloquear a reutilização de intenção sem a auditoria válida, tratar o estado como inconsistente e oferecer reconciliação explícita; garantir que nenhuma saída ou API a apresente como devidamente auditada. Não apagar o histórico ou fabricar retroativamente um ator.

3. **Consulta não mostra invalidação (MEDIUM, clareza de operação).** Criei intenção pela API de domínio, alterei o assunto da campanha e conferi que a aprovação foi invalidada com razão `campaign_changed`. Apesar disso, `listRealScheduleIntents` continuou retornando `pending_safety_gate`, sem indicar a revisão inválida. Nenhum job foi criado e não existe consumidor de intenções nesta fatia; portanto, não demonstrei envio indevido. **Recomendação:** expor estado derivado explícito para aprovação/revisão inválida ou expirada, preservando intenção e auditoria, e exigir nova revisão antes de qualquer futura materialização.

## Verificações

- `npx --offline --yes node@22.23.3 --test tests/campaign-schedule-intents.test.mjs tests/campaign-approval-contract.test.mjs tests/sns-event-identity-migration.test.mjs`: **10/10, exit 0**. Esses testes não cobrem os três cenários acima.
- A inspeção do código confirmou que o scheduler existente filtra `sendMode === 'local'`; isso não comprova processamento real de agendamentos.
- A cobertura de concorrência entre processos, fluxo HTTP completo, restore posterior à 0005 e verificação abrangente dos triggers não foi concluída nesta revisão. Não interpretar ausência de outros achados como aprovação.

## SHA-256 dos bytes examinados

| Arquivo | SHA-256 |
| --- | --- |
| `server/migrations/0005-campaign-schedule-intents.mjs` | `913c34780f32a76ef01d16809c83b17310e0a5d2fa95e73e0440cdb1f08e7f24` |
| `server/campaign-schedule-intents.mjs` | `4b145aa0807cc90b0597c10b02d31819e3e8df09e6866c03792dcca1f312cef5` |
| `server/app-core.mjs` | `539e7af1a57f5175a305e87e0e54f658ef7acb1281ae3b6793d988e01975e153` |
| `tests/campaign-schedule-intents.test.mjs` | `f4f6379d74f06a79c782607be8303fd6935abae148057c0867055469398ff997` |
