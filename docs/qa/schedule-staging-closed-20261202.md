# Staging fechado de agendamento — 02/12/2026

O incremento adiciona um schema candidato e passos síncronos para preparar jobs em lotes de até 128. Cada lote exige transação do chamador, revisão aprovada, intenção não cancelada, consentimento vigente e ausência de supressão. O header vincula intenção, revisão, geração de autoridade, ID estável, progresso e motivo; cursor obsoleto não repete destinatários. Um registro antigo de tentativa automática sem header correspondente continua exigindo reconciliação.

Os jobs persistem com status físico `staged`; `posta_visible_jobs` só os representa como `queued` quando o header correspondente está `published`. A publicação altera header/campanha e grava o marcador imutável. Não atualiza N status de jobs. Vínculos de consentimento e aprovação permanecem presentes. A helper de claim aceita apenas linhas publicadas; um trigger também recusa promover um job preparado para processing/accepted antes da publicação.

Três testes dirigidos passaram:

1. Dois lotes para 129 destinatários, zero jobs visíveis antes da publicação, claim recusado antes e aceito depois, sem alterar os 129 status durante publicação.
2. Cancelamento e revogação entre preparação e publicação impedem visibilidade e conservam o histórico privado.
3. Cursor obsoleto não duplica destinatários; falha injetada no lote seguinte reverte jobs, vínculos e progresso.

## Limites e próxima integração

Este módulo NÃO está ligado ao main executor, entrada produtiva, timer ou worker. A constante de schema NÃO está registrada como migração; nunca é aplicada em runtime. Os atributos de diagnóstico/horário usados nos testes são sintéticos e não são capacidades operacionais. A composição futura deve fornecer decisões privadas derivadas de FD8/FD6 e verificar novamente antes do commit.

`published-job-visibility.mjs` está preparado, mas todos os leitores de jobs, controles, relatórios, callbacks de SES e worker ainda precisam adotar o contrato antes de instalar esse schema. A migração deve recusar status staged preexistente, preservar filas históricas e ocorrer antes de selar captura/catálogo V2. A seleção host V3 e a transição autenticada continuam pendentes.

O publicador ainda conserva verificações completas de aprovação, audiência/consentimento e o trigger legado de materialização que conta jobs. Portanto não representa publicação O(1) completa nem atende AC9; substituir essas verificações requer os índices de negócio autenticados e prova de completude em desenvolvimento por Dados/Arquitetura. Não se deve ativar produção com somente a raiz incremental ou contadores fornecidos pelo chamador. Staging continuará fechado até integrar todas essas condições e executar concorrência, recuperação e baseline real. Nenhuma mensagem externa foi enviada.

## Gates locais

`npm run lint` passou (zero erros, seis informações); `npm run typecheck` passou. `npm test`: 1802 testes, 1784 PASS, 18 skips, zero falhas, 100,5 s. Logs `/tmp/posta-staging-{lint,types,full}.log`; `git diff --check` passou. Hashes dos quatro arquivos do recorte em `schedule-staging-closed-20261202-hashes.json`. A suíte compartilhada inclui alterações paralelas; estes resultados não substituem a revisão independente do staging, ainda pendente.
