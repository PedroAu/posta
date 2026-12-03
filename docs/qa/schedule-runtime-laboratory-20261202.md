# Migração 0011, visibilidade da fila e scheduler V1 fechado — 02/12/2026

## Resultado

A migração aditiva `0011` registra o staging e sua relação de leitura. Os leitores normais, relatórios, reconciliação, correlação SES/SNS, tokens e o worker passam a observar apenas jobs legados ou jobs de staging com header publicado, marcador de materialização consistente e ausência de cancelamento. A aquisição, pausa, cancelamento e supressão preservam os estados físicos e o histórico. Um header isolado não libera a fila.

O coordenador executa um passo automático por vez na mesma fila serial do FD7. A decisão privada recebe diagnóstico FD8 e relógio FD6 autenticados, verifica o journal/head, seleciona intenção vencida e prepara até 128 destinatários; outro passo publica o marcador. A autoridade recebe operationId estável por materialização/passo/cursor. Reserva, efeito local, journal e confirmação seguem o executor existente. Falha ou resposta perdida após reserva exige reconciliação, sem novo lote automático.

**Ativação em produção permanece fechada.** O caminho V1 funcional exige contexto de fixture internamente emitido; um parâmetro do chamador não muda esse gate. O entrypoint normal já conecta o timer ao canal de diagnóstico, mas retorna `activation-closed` em contexto operacional. Nenhum envio AWS foi realizado. O teste de worker usa transporte SMTP sintético.

## Migração e compatibilidade

- Migração explícita, transacional, recusa jobs `staged` preexistentes e preserva registros legados.
- Schema 0010 validado continua compatível quando a única pendência é 0011. Isso permite recuperação do histórico sem aplicar DDL automaticamente. Pendências adicionais são recusadas.
- Leituras físicas intencionais: backup/checkpoint, detecção conservadora de conflito de enfileiramento, contenção e validação integral do staging. Esses caminhos não publicam destinatários nem autorizam envio.
- Supressão continua atingindo jobs privados; descadastro posterior à publicação prevalece antes do claim. Worker valida aprovação e consentimento novamente antes do transporte.

## Evidências

- Suíte compartilhada: **1838 total, 1820 PASS, 18 skips, zero falhas** (`/tmp/posta-stage-runtime-final-full.log`). A contagem inclui trabalho concorrente de dados. As correções posteriores de exclusão mútua/enumeração recebem testes dirigidos independentes; não representam aceite operacional.
- Dirigidos de main/contexto, staging, leitores e QA: **53/53 PASS** no Node 22 serial, após correções de enumeração/mutex (`/tmp/posta-qa-scheduler-runtime-directed.log`). Cinco cenários runtime também passaram na regressão de desenvolvimento (`/tmp/posta-stage-runtime-qa-fixes.log`).
- Token snapshot: 22/22; pacote do coordenador: 19/19. Lint sem erros (seis avisos informativos existentes), typecheck e build aprovados.
- HTTP/worker: invisibilidade antes da publicação; pausa/retomada; cancelamento; descadastro; header sem marcador; atendimento entre lotes de 128/129 destinatários; histórico migrado preservado.
- Duas conexões SQLite demonstram invisibilidade antes do commit e restauração por rollback. QA confirmou recusa de instalação/geração divergentes.
- Runtime: timer periódico publica sem comando HTTP de materialização; clock indisponível ou grant inválido não reserva; cota insuficiente não reserva; confirmação perdida mantém lote privado e é reconciliada sem duplicação.

## Correções encontradas durante a revisão

O mutex do contexto agora é adquirido antes do primeiro `await`. A enumeração é limitada a 32 intenções por passagem, continua após rejeição de negócio ou staging bloqueado e mantém cursor privado entre ticks, retomando do começo ao chegar ao fim. O cursor só organiza progresso; cada página ainda depende de auditoria integral e do head autenticado.

## Limites e próximos passos

A publicação muda um marcador, mas a validação ainda varre aprovação/consentimento e a cota; o trigger legado também conta jobs. Portanto **não comprova O(1), AC9 ou ausência de bloqueio em lote grande**. Faltam seleção/migração selada V3, índices/read-set completos, contador de cota autenticado e medições concorrentes da aplicação.

O grant temporal restringe todo intervalo a `[max(dueAt, windowStart), windowEnd)`. A leitura local de relógio só veta divergência, considerando a quantização de um milissegundo; não autoriza sincronização. O monitor Python, crescimento do erro/frequência e latência de revogação antes do commit exigem integração e prova no host. Checagem `end` após commit não substitui isso; falha posterior é incerta. O limite de 60 segundos herdado do cliente não prova precisão operacional.

Hashes dos arquivos revisáveis: `schedule-runtime-laboratory-20261202-hashes.json`. Parecer de staging/readers: `schedule-staging-independent-20261202.md`. Revisão independente do runtime em `schedule-runtime-independent-20261202.md`: 53/53 testes Node 22 aprovados, incluindo mutex concorrente, intenção expirada anterior e perda de end após commit. Story 1.2 continua Draft, sem AC de execução real encerrado.
