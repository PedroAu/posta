# Publicação 0018 — estado de controle autenticado — 03/12/2026

O caminho de publicação 0018 agora prova o estado de controle da campanha e valida os efeitos adicionais do trigger 0017. **Não houve seleção produtiva, migração operacional, envio ou benchmark neste recorte.** QA independente e gate geral convergido permanecem necessários. O último benchmark anterior continua com timeouts HTTP de 60 segundos; os testes abaixo não aceitam AC9.

## Contrato implementado

`read_queue_control_state_v1` indexa a relação física `campaign_queue_control_state(tenant,campaign)`. O leitor existente prova presença/ausência completa, multiplicidade e linha primária tipada sob o mesmo root atual. O domínio usa singleton ou ausência explícita. Na presença, exige identidade exata, status `draft` coerente com B/domínio e versão inteira de 0 até MAX_SAFE−1. NULL, paused, cancelled, deleted, estados terminais ou já queued recusam. Ausência não substitui as demais provas de runtime/materialização ausentes, intenção sem cancelamento, aprovação B ativa, validação, scopes, contadores, quota, diagnóstico e janela.

A decisão privada WeakMap conserva o OLD inteiro (tenant, campaign, version, status), ou null comprovado. Após reserva/observe, o handler reexecuta a prova e compara todos os campos com a decisão original; o identificador da operação inclui esse estado apenas no perfil novo. ABA draft→paused→draft com versão alterada recusa a decisão original. Nova decisão sobre versão atual tem identidade de autoridade distinta. MAX_SAFE rejeita antes da escrita; MAX_SAFE−1 incrementa exatamente uma vez, sem reset/clamp.

O seletor reutiliza o catálogo **integral exato 0018** já compilado da migração; o pin 0016 não foi alterado, e 0017/desconhecidos continuam fallback. Alterar só uma flag/versão não autoriza publicação. Trigger extra de controle recusa o perfil. Os demais objetos internos continuam sob validação própria do gateway, e nenhuma API pública de boolean/SQL/callback foi criada.

## Inventário transitivo e oracle

Writer permanece fixo: INSERT scope, UPDATE header→published, INSERT runtime, INSERT marker, DELETE scope. Antes de admitir 0018 foi identificado o efeito de `campaign_queue_state_runtime_insert`, instalado em 0017: UPSERT sobre a chave tenant/campaign. O oracle acrescenta, no ponto observado entre captura do runtime e mudança compact_state:

- Ausência comprovada: um INSERT da linha com version0/statusqueued.
- Presença: DELETE OLD inteiro e INSERT com mesma identidade, version+1/statusqueued.

Não há alteração em `campaign_queue_control_operations`. A comparação do gateway continua index-a-index sobre os eventos completos: nenhuma redução por delta líquido ou relaxamento de ordem foi introduzido. Os testes operacionais normais e de confirmação perdida executam essa comparação real, incluindo os triggers de compact_state/contadores/quota e os dois eventos do scope. Se ordem/efeitos divergirem em outro schema/runtime, a conclusão não é emitida e o caminho falha fechado.

A publicação continua exigindo relação compact_state completa (limite64) e exatamente uma revisão ativa correspondente. Relação maior/ambígua continua fallback, sem declarar faixa truncada completa. O novo perfil não relaxa essa restrição. Oracles existentes de versão 0016 permanecem com os mesmos efeitos.

## Evidências

**26 casos Node22/Linux PASS, sem skips, em execuções seriais:**

- `stage-revision-identity-fastpath-v2` (4) + `schedule-publish-fastpath-v2` (3): 7/7, incluindo regressão operacional 0016 e fluxo 0018. Log `/tmp/posta-publish0018-smoke.log`.
- `schedule-publish-0018` (5): presença/ausência, oracle comparado a todas as linhas de negócio alteradas, rollback, decisão consumida, novo retry, ausência de leitura explícita do histórico; ABA; estados proibidos/NULL/overflow; incremento máximo seguro; recusa de trigger desconhecido. Log `/tmp/posta-publish0018-domain-final.log`.
- `schedule-publish-0018-operational` (3) + QA legado `qa-schedule-publish-fastpath-v2` (4): 7/7. Antes/depois reserve a linha de controle é relida; nenhuma auditoria global nem SELECT explícito do histórico durante publish. Confirmação perdida exige reconciliação sem duplicar marker/incremento. Revogação FD6 após reserva deixa jobs staged, quota0, versão antiga, zero runtime/marker/scope. Log `/tmp/posta-publish0018-operational.log`.
- `campaign-revision-identity-migration` (7): preservação/migração e publicação com nova expectativa reviewed. Log `/tmp/posta-publish0018-migration.log`.

Package coordinator19/19, lint/typecheck e Biome dirigido PASS. Logs `/tmp/posta-publish0018-{package,lint,typecheck,domain-lint}.log`. Nenhum npmtest geral ou benchmark repetido neste recorte. A QA antiga é regressão executada, não substitui parecer independente sobre as fontes novas.

A fixture de ausência constrói esse input **antes de gênese/captura**, retira um marcador de negócio e restaura seu trigger exato; isso exercita a ausência explicitamente prevista no contrato, não uma autorização para deletar marcador na conexão produtiva. Os demais testes modificam somente linhas de negócio pelo gateway normal. Nenhum exercício bloqueado de captura/ledger foi repetido. A instrumentação de SELECT demonstra ausência de query explícita do payload; cobertura das consultas internas SQL depende adicionalmente do catálogo pinado e das guardas revisadas.

## Catálogo, promoção e pendências

O índice novo altera indexCatalogHash/root em schemas que contêm `campaign_queue_control_state` (0017/0018). Portanto requer reconstrução/cópia, nova geração e vínculos/selos administrativos correspondentes; não pode ser injetado em uma geração aberta. Plano selado permanece alvo0013, sem ampliação. Nenhuma prova sintética concede autoridade de envio.

Próximos passos: QA independente destes oito hashes; gate geral convergido; diagnóstico do custo residual e comparação HTTP somente com coordenação de carga. Publicação deixa seu fallback integral apenas no catálogo0018 reconhecido e com todas as provas; chamadas de relatório/controles/descadastro ainda mantêm suas auditorias integrais. Não se atribui antecipadamente ganho de latência a esta alteração.
