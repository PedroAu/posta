# Story 1.1 — desempenho e autorização no worker

**Data:** 2026-11-03  
**Estado:** proposta arquitetural para revisão; não é implementação nem gate de aprovação.

## Diagnóstico

`requireCampaignApproval` chama `inspectCampaignApproval`, que chama `sameRevision` e reconstrói `snapshot`: lê contatos e supressões, filtra, ordena e calcula hashes de toda a audiência. O worker chama essa cadeia no claim e outra vez antes do adaptador, por job. Para N destinatários, isso reprocessa uma audiência de N pessoas cerca de 2N vezes, bloqueando o event loop com trabalho aproximadamente quadrático. Substituir um filtro aninhado por `Set` melhora o snapshot individual, mas não elimina sua repetição por destinatário. O relatório de revisão independente registra uma medição local de 10 verificações em cerca de 3,9 segundos com 15 mil contatos; esse número é dependente do ambiente, não é limite operacional.

## Direção proposta

1. Reconciliar snapshot completo e hashes na criação da revisão, aprovação e materialização da fila; manter essas operações na transação de escrita já exigida. A revisão e seu conteúdo devem ser imutáveis e vinculados à identidade de campanha e audiência.
2. Usar uma consulta pontual no caminho quente: buscar aprovação e revisão pelo tenant, campanha e revisão vinculada ao job, exigir ambas ativas e verificar janela com relógio do servidor. Persistir limites UTC em campos pequenos validados ou extraí-los por SQL de payload validado, sem desserializar no JavaScript o payload contendo toda a audiência a cada job. Ausência de tabela, campos, versão de contrato ou inconsistência deve recusar a transmissão.
3. No claim, dentro de `BEGIN IMMEDIATE`, verificar o vínculo exato job→revisão→aprovação, status/pausa e elegibilidade do destinatário por consultas indexadas; realizar claim condicional e confirmar a transação. Não confiar apenas na revisão armazenada na entidade mutável da campanha: o job deve identificar a revisão aprovada que o originou, ou demonstrar vínculo equivalente imutável.
4. Imediatamente antes da chamada externa, repetir a leitura pontual do vínculo, janela, estado operacional, consentimento e supressão do destinatário. Não colocar `await` entre essa última checagem e o início da chamada. A transação não pode garantir revogação retroativa após o início da chamada; documentar esse limite e preservar resultado incerto sem retry automático.
5. A consulta rápida só é segura se **todas** as alterações relevantes invalidarem revisões e aprovações na mesma transação que modifica dados, inclusive escrita por outro processo, edição seguida de reversão, exclusão, nova revisão, settings, contatos e supressões. Triggers atuais precisam de auditoria completa: operações UPDATE que mudam tenant devem invalidar tanto o tenant antigo quanto o novo; exclusões de campos como status operacional não podem esconder alterações do conteúdo aprovado. Se a cobertura ou integridade das triggers não for comprovada, manter reconciliação integral e impedir liberação real; cache em memória por si só não é uma garantia.
6. Proteger o histórico e a identidade contra UPDATE/DELETE inesperados e validar schema/migration e checksums. Em vez de confiar em caches longos, cada verificação rápida consulta o estado persistido; falha ou inconsistência pausa a fila. Alterações necessárias de schema e índices pertencem a uma migration versionada e devem ser revistas por @data-engineer.

## Testes necessários antes de substituir a verificação integral

- Comparar decisão rápida com reconciliação integral para corpus sintético de campanhas, segmentos, públicos fixos e supressões; ausência ou divergência deve bloquear.
- Em duas conexões/processos, alterar e reverter campanha, contato, consentimento, supressão e settings entre aprovação/claim/chamada; verificar invalidação durável, isolamento de tenant e nenhuma chamada posterior ao bloqueio. Incluir mudança de tenant, criação de revisão substituta e manipulação de job vinculado a revisão diferente.
- Relógio controlado: início inclusivo, fim exclusivo, expiração entre claim e chamada e recomeço após reinício; nenhuma autorização renovada implicitamente.
- Testar supressão e descadastro no destinatário depois do claim e antes da última checagem; também documentar o limite de chamada já iniciada.
- Executar teste de capacidade com 15 mil contatos e processamento sintético de lote, medindo duração, atraso do event loop e número de reconstruções completas. Comparar com baseline sob mesmas condições; não inventar SLA. O custo total não deve crescer como N snapshots integrais para N jobs.
- Reexecutar lint, typecheck, testes e build e submeter mudanças a revisão independente. Provider deve ser falso e dados sintéticos.

Esta proposta não demonstra que as triggers atuais cobrem todos os caminhos, não autoriza deploy ou envio e não substitui os gates da Story 1.1.
