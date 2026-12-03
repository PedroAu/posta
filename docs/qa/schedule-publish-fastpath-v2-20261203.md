# Publicação autenticada V2 — 2026-12-03

## Problema medido e implementação

O perfil por etapa do workload real de laboratório `--reviewed-batch-0016 3 129` mostrou que a publicação de 129 destinatários demorava 21,250s, dos quais 20,566s eram quatro auditorias integrais (rebuild 20,460s). O writer de publicação levou 8,463ms e a atualização incremental 158,194ms. Initial ainda consumiu 27,445s: auditorias 13,375s, read batches 6,090s e finishMutation 6,308s. Batch levou 1,417s. Tempos de funções aninhadas são inclusivos: não devem ser somados. A maior pausa da rodada foi 38,069s. Esse diagnóstico motivou tratar publicação antes de ampliar otimizações de initial.

O executor agora aceita somente uma decisão privada `schedule-publish` cujo step original seja `publish`, com prova completa emitida pelo gateway. Não há boolean público que habilite a rota. O pin compilado inclui 14 tabelas, seus índices e triggers canônicos da migração 0016, inclusive a origem dos contadores de jobs. Qualquer schema não reconhecido conserva verificação integral. A captura e o schema global permanecem pinados pelo gateway.

Provas incluem intenção/auditoria/ator/tenant/configuração, aprovação compacta e validação ativa, raízes de dependências, header/certificado globais e por tenant, ausência de materialização e do scope singleton, unicidades de runtime por campanha e materialização, contador de intenção/campanha/cota e FK para a revisão compacta. A relação `compact_state(tenant,campaign,revision)` enumera **todos** os registros, inclusive invalidados; apenas uma relação completa com exatamente um registro ativo da revisão permite o modelo de transição atual. Relações maiores que 64 ou múltiplos ativos mantêm o caminho integral, sem confundir página parcial com conjunto completo.

O cursor final do header precisa ter uma linha física autenticada e prova de ausência de qualquer membro posterior na árvore ordenada. A prova usa chave BINARY memcomparable e fronteira exclusiva, preservando Unicode/NUL; não interpreta SELECT vazio como ausência. O contexto de tenant não prova por si a propriedade da revisão: os vínculos de intenção/compacto já autenticados estabelecem essa relação.

Após reserve/observe, todas as provas são refeitas na nova transação contra o mesmo head, FD6, geração, operação e decisão. FD8, janela e flags permanecem revalidados pelo contexto. O nonce de publicação é criado dentro da decisão privada e reutilizado. Writer fixo de cinco statements exige `changes===1`, insere scope, publica header, insere runtime status e marker e remove scope. Oracle compara 16 eventos OLD/NEW exatos, incluindo contador/quota sem alteração no header, mudança compact_state e aumento de visibilidade/quota no marker. A conclusão opaca one-shot permite journal/head na mesma transação; snapshotVerified não passa a significar auditoria global.

## Validação deste recorte

- Node22/Linux: **16/16 PASS** em `schedule-publish-fastpath-v2`, `ordered-index-v2`, `qa-ordered-index-v2` e `qa-schedule-certificate-lifecycle-v2`. Log `/tmp/posta-publish-directed-final.log`, terminal0.
- Prova produtiva de publicação inclui leitura antes/depois da reserva, zero `PRAGMA integrity_check` no hot path, confirmação perdida, recusa de nova reserva e recuperação integral com um único marker, três jobs visíveis e cota três. Reabertura audita o estado resultante.
- Compilação de pin reproduz migrações reais; fixture parcial e trigger adicional recusam a seleção. Testes de sufixo verificam ordem BINARY, ausência, omissão e fronteira alterada. A primeira expectativa de teste confundia duas faixas com o mesmo resultado vazio; corrigido o teste para mudar o conjunto real, sem alterar algoritmo.
- A primeira comparação encontrou um defeito real no retorno normal: o consumidor do recibo confirmado ainda exigia scope `schedule-stage`. Corrigido para guardar a fase original no WeakMap privado do executor e validar essa mesma fase ao consumir o recibo. Nenhum caller pode escolher essa fase. O teste adicional normal passou **1/1 Node22**, incluindo ausência de reserva duplicada no tick seguinte e reabertura limpa; os dois casos originais de publicação também passaram com o patch. Logs `/tmp/posta-publish-confirmed-final.log` (uma expectativa do teste novo foi ajustada de campo inexistente `confirmed` para contrato real `state`) e `/tmp/posta-publish-confirmed-normal.log` (terminal0). A primeira rodada after falha está preservada como `schedule-publish-http-after-before-confirm-fix-20261203.*` e não conta como ganho de desempenho.
- Lint e typecheck finais PASS. Package coordinator inicialmente 18/19: único FAIL foi digest de launcher divergente durante WIP da infraestrutura, encaminhado ao owner, sem editar o pin alheio.

## Método e limites

Instrumentação diagnóstica gerada somente em cópia descartável por `tests/bench/instrument-schedule-snapshot.mjs`; recusa checkout e captura sem manifesto. Não substitui gates/SQL/fences. `schedule-phase-profile-20261203.jsonl`, `.stderr`, `-source-hashes.json` e `-instrumentation.json` preservam bytes e resultados. Node22.23.5/Linux arm64, Docker, rede none, fontes e dependências readonly. Supervisor/autoridade e dados sintéticos; não há AWS ou envio.

Comparação controlada de publicação usa snapshot separado e overlay temporário que força **somente publish** a manter auditoria integral no controle. Demais writes/provas/fastpaths e carga são idênticos. Ambos os processos finais terminaram exit0; não confundir perfil instrumentado com baseline controlado. A primeira tentativa after falhou no pós-confirm, foi preservada e excluída; após corrigir a fase do recibo, ambos os modos foram repetidos com os mesmos bytes corrigidos.

**AC9 permanece pendente**: initial ainda faz auditorias e escrita inicial extensa; batch ainda autentica integralmente o parent histórico da FK. Não há aceite de 10mil/15mil, p95 populacional, funcionamento externo ou ativação produtiva. Catálogo adicional muda compromisso e exige seleção/migração autenticada; não instalar índices numa geração ativa. Schemas posteriores que mudem guards/counters precisam revisão própria antes de emitir esta prova. Auditoria integral de bootstrap/recovery e exclusividade física continuam necessárias.

## File List

`scripts/compile-schedule-publish-schema.mjs`; `server/intake/schedule-publish-{schema-compiled,schema-v2,write-v2}.mjs`; `server/intake/{schedule-materialization-v2,readset-index-catalogue-v2,ordered-index-v2,main-checkpoint-v2-gateway,async-commit-executor-engine,operational-main-coordinator-context-engine}.mjs`; `tests/{schedule-publish-fastpath-v2,stage-batch-fastpath-v2,ordered-index-v2}.test.mjs`; `tests/bench/instrument-schedule-snapshot.mjs`; este relatório e evidências de perfil/comparação; bloco próprio Story1.2.


## Comparação controlada final

| Destinatários | Publicação integral | Prova de publicação | Variação total | Maior pausa controle → prova |
| --- | ---: | ---: | ---: | --- |
| 3 | 15,846s | 15,161s | −4,32% | 2,245s → 1,959s |
| 129 | 119,771s | 99,066s | −17,29% | 40,825s → 41,604s |

A maior pausa de129 **piorou1,91%**. Sessão teve p95 observado41,725→42,530s; inspeção41,510→42,300s; descadastro inexistente/feedback/fila ficaram próximos de39,869→40,643s. Cada rota teve apenas5amostras em129 (6em3), portanto p95 coincide com máximo e não estima estabilidade populacional. Heartbeat teve74amostras emambos, p95 4,565→4,666s. Não há aceiteAC9. Initial permanece idêntico entremodos e não foi otimizado neste recorte.

Ambos os modos concluíram com5reservas/head5para3 e7reservas/head7para129, semtimeout/falha. Controle final26860 e after52027 terminaram0; todos os processos deste benchmark encerrados e host liberado. A aplicação respondeu sessão200, inspeção404, token inexistente404, feedback503 e fila503. Essas sondas avaliam latência desses caminhos; não comprovam descadastro válido, entrega SNS ou controle de fila produtivo.

Node22.23.5/Linux arm64, imagemDocker7c400d78797d8cbe3f6bb21d2227b86af4cd24b0014cc9f62ff989cc16de988e, rede none/128pids/3GiB, fontes e node_modules readonly. Comando interno nos dois modos: `node tests/bench/schedule-compact-http-workload.mjs --reviewed-batch-0016 3 129`. Apenas controle monta overlay executor com `compactSelected=compactCandidate?.step==='publish'?null:compactCandidate`; a fase confirmada corrigida está presente emambos. O manifesto registra o patch mínimo na cópia, mantendo todos os outros bytes capturados. O time não executou ensaios pesados simultâneos; processos ociosos do host não foram eliminados. Uma rodada por modo, UUID/timestamp novos e mesma carga sintética. Driver dispara cinco sondas emparalelo, espera terminar e pausa1s; não representa taxa fixa de chegadas. Elapsed inclui preparação dafixture. Perfil0016 não cobre rollout0017/V7.

Artefatos finais `schedule-publish-http-{control,after}-20261203.{jsonl,stderr}`, `schedule-publish-http-20261203.json`, `schedule-publish-http-20261203-{source-hashes,control-manifest,confirm-fix-manifest}.json`. Fontes para QA em `schedule-publish-fastpath-v2-20261203-hashes.json`. Suíte npmtest geral e QA independente ainda pendentes do graph convergido; parent coordena os próximos slots.

Package coordinator final: **19/19 PASS**, após infraestrutura corrigir o pin do launcher; log `/tmp/posta-publish-package-final.log`. O manifesto QA mantém o contexto histórico testado. Após captura, o owner de FD33 acrescentou seu vínculo de configuração no contexto compartilhado; gateway/executor/handler e demais fontes deste recorte continuam com os hashes registrados. Revisão convergida do contexto será necessária.
