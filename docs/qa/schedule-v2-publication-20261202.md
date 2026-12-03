# Scheduler V2: publicação autenticada e recuperação

Desenvolvimento local de Story 1.2 (Draft), 02/12/2026. Nenhum envio, chamada AWS ou ativação produtiva. A ativação automática continua fechada no entry/context operacional.

## Comportamento implementado

O tick V3 seleciona intenções e membros por índices autenticados, usa decisões privadas vinculadas ao gateway e revalida o mesmo domínio na transação do executor. Lotes criam jobs privados. Certificado persistido vincula conteúdo/janela, identidade da materialização e raízes de aprovação, contato, supressão, epochs e demais dependências. Alterações exigem nova rodada paginada antes de publicar. A página final de129 destinatários mantém o limite128 do cursor; não omite nem reinterpreta o restante.

Migração0012 registra contadores de fila e validação. Publicação usa contadores por intenção/campanha e o marcador, preservando o guard legado integral quando não há certificado. Um escopo transitório gerado apenas na aplicação privada é inserido e removido na mesma transação; bootstrap/auditoria integral recusam um escopo persistido. Conexões writers0012 usam recursive_triggers ON para preservar deltas de REPLACE. Migração recusa fila ativa, incluindo staged, e não muda automaticamente um banco journalled.

O certificado e valores serializados não são autoridade: prepare/apply exigem gateway e receipt originais, head autenticado, FD6 e diagnóstico/time materializados internamente. O contexto não expõe banco nem callbacks de mutação.

## Evidência funcional anterior à otimização de leitura

- Compatibilidade migração/readers/bootstrap:43/43 locais PASS.
- QA independente domínio:7/7 Node22 PASS em `schedule-materialization-v2-independent-20261202.md`, incluindo129, identidade/cota/status/cancelamento e decisão stale.
- Runtime Linux Node22 dirigido:3/3 PASS (`/tmp/posta-schedule-v2-recovery-final.log`): tick stage→publish; confirmação incerta após stage; confirmação incerta após publish. Recuperação abre sessão recovery-only e reconcilia journal original. Cada cenário termina com3jobs,1certificado,1marker,2reservas totais, sem segunda aplicação do efeito local.
- Auditor compacto fechado:4/4 PASS, incluindo lista fixa15000; preserva payload/hash e compara snapshot legado independente e todos os membros. O resultado compacto tem menos4KiB nesse fixture, não copia a lista e permanece gatewayBound:false/activationPermitted:false. Ainda não há seleção/persistência dessa projeção no runtime.
- Migração0012 positiva preserva linhas históricas/protected snapshot, inicializa contadores, não cria certificados automaticamente e recusa staged ativo.
- Suíte geral intermediária:1923 testes,1882PASS,8FAIL,33skip. As8falhas foram expectativas de fixture0011 e contagem sem o singletonquota; corrigidas. Reexecução dirigida desses arquivos:14/14 PASS. Isso não substitui a rodada geral final.

## Workload diagnóstico e limite de AC9

Script `tests/bench/schedule-v2-workload.mjs`, Node22.23.5 Linux com rede desabilitada,3 e129 destinatários. Esse primeiro ensaio compartilhou host com testes dirigidos; números são diagnósticos, não benchmark controlado nem aceite.

| Público | Fase | Prepare | Apply | Finish da árvore | Atraso da sonda event-loop |
|---|---|---|---|---|---|
|3|initial|337,5ms|331,7ms|173,8ms|862,6ms|
|3|publish|222,7ms|207,4ms|53,5ms|505,6ms|
|129|initial (128)|6207,3ms|6518,1ms|4985,1ms|17733,6ms|
|129|batch (1)|262,8ms|274,7ms|78,8ms|638,0ms|
|129|publish|199,2ms|195,8ms|53,4ms|465,3ms|

Não inclui RPC, full-readset do executor nem sondasHTTP de sessão/descadastro/webhook/controles. A publicação do domínio não repete scan de todos os staged jobs; entretanto baseline/recertify ainda usam reconstrução integral de aprovação e o verifier ainda faz auditoria integral. O lookup de revisão legada contém JSON monolítico do público. Portanto **AC9 não está atendido**, mesmo que o UPDATE final do marcador seja escalar. O p95 de poucas fases do script é descritivo, não SLA nem distribuição de produção.

Dados está otimizando leitura em lote revogável e protegida; a comparação posterior deve manter fences/provas e declarar carga concorrente. Projeção compacta persistida, gateway read-set completo, deltas/captura, workload de escala e sondas reais continuam necessários antes de ativação.

## Fechamento deste recorte

Após a leitura em lote de dados, Linux Node22 executou **21/21 PASS** (`/tmp/posta-schedule-v2-linux-final.log`):13 cenários V3/recuperação,4 auditor compacto,4 backfill. A projeção compacta preparada agora possui schema separado, depósito imutável atômico sob gateway/receipt pareados, idempotência, rollback preservando payload e invalidação capturada por settings/revisão/aprovação. Esse schema **não está registrado no catálogo0012 nem selecionado pelo scheduler**; decisão de refresh/drift e integração ficam para o próximo recorte. Fonte JSON é validada em bytes UTF-8 e parser estrito, sem aceitar duplicatas; o conjunto compacto/backfill foi repetido após esse ajuste.

Gates compartilhados finais: `npm test` **1928 total,1895 PASS,33 skip,0 FAIL**, log `/tmp/posta-read-batch-full.log`; `npm run lint` PASS (6 avisos informativos preexistentes), `npm run typecheck` PASS; packager real **19/19 PASS** com política inalterada, conforme [relatório de dados](main-read-batch-v2-20261202.md). Uma execução geral duplicada foi cancelada; `/tmp/posta-schedule-v2-full-final.log` é incompleto e não foi usado como evidência de aprovação.

A medição pós-batch de dados reduziu o atraso sintético128 de17,49s para6,35s; prepare735ms/apply968ms/finish4623ms. Publicação129 ficou130ms. O pré compartilhou host com testes; o pós foi executado após seu encerramento. A comparação não é SLA/controlada. **Persistem segundos de bloqueio e falta de sondas reais: AC9 NÃO atendido.** Preservados full-readset, fences, posse exclusiva e todos os limites de ativação. Encerramento deste incremento libera revisão/arquitetura; não encerra o objetivo de agendamento e envio reais.
