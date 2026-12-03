# queue.result: chunks autenticados — 03/12/2026

Recorte da Story1.2 aprovado por @architect após o gate geral do replay (2111 PASS/89 skip). O novo caminho privado remove as duas auditorias integrais de cada consulta queue.result somente no catálogo0018 exato. Preserva reconstrução completa dos bytes, autorização e observação da autoridade. Não altera envio, provider, cleanup, escrita, cache ou protocolo HTTP/FD7.

## Readset e equivalência

São reutilizados, sem alterações de definição, os índices de sessions/users/tenants, queue_operation_id, entities_id, queue_control_state, runtime_campaign, staging_materialization, materializations e intents_id. Cada consulta prova faixa completa, cardinalidade/multiplicidade1 e linha física inteira contra a folha primária autenticada. Ausência de runtime é explícita. Ausência de operação/entidade exigida retorna404; não autoriza fallback.

Com runtime presente, são verificadas todas as conjunções de CAMPAIGN_RUNTIME_SQL.published: identidade materialization/tenant/campaign/revision/generation do header, state published e staged_count=total, materialization vinculada ao mesmo intent/tenant/campaign/revision/count, e mode igual ao intent. Comparações não equiparam NULL a NULL. Ambiguidade ou prova inválida fecha. O marker corrente deve existir, ter status igual à campanha efetiva e version inteira segura; sua versão não é comparada à versão histórica da operação.

O helper puro mergeCampaignRuntimeStatus é compartilhado com o legado e preserva spread/ordem: JSON da entidade + id/created, overrides/status operacionais. inspectCompletedQueueResult também é compartilhado: mesma lista de exclusões editorial, base_digest, overlay result_fields, ordem de result_keys, JSON.stringify, bytes e SHA256, offset múltiplo2048 e limites, chunk base64. Não se introduziu canonicalização nova nem fingerprint em queue.result. Erros de operação/ator/campanha/digest404, editorial/resultado409 e offset400 são preservados. O resultado pode ser histórico após outro pause/resume/cancel quando o editorial ainda confere.

A capability opaca WeakMap prende conexão/gateway, raiz, catálogo, instalação/store/generation/epoch/policy/tenant/owner, request inteiro, usuário e imagens tipadas inteiras de todas as linhas/ausências. Só pode ser finalizada uma vez; clone, request/geração/raiz divergentes ou revogação são recusados. Antes e depois de observeHead CONFIRMED o contexto valida head/version/position/commitment/snapshot e FD6; a segunda transação refaz o readset inteiro e revalida sessão/owner/demo/tenant/expiração, inclusive ao fim da prova. Não há SQL/linhas plain fornecidos pelo cliente como evidência. Tokens e imagens não são retornados ou registrados em logs.

Catálogo0017 exatamente reconhecido mantém auditoria integral. Catálogo desconhecido, índice faltando em0018, prova ambígua/corrompida ou dado requerido ausente não são convertidos em fallback permissivo. Bootstrap/recovery integral, fence físico e hipóteses existentes do gateway continuam necessários. Nenhum snapshotVerified global é fabricado.

## Verificação

Rodada final serial Node22.23.5/Linux, Docker com network none e workspace readonly: **24/24 PASS,0 skip,143,269s**, terminal0. Log `/tmp/posta-queue-result-regression.log`.

- Novos4 casos readset: chunks Unicode/NUL/JSON ordenado em várias páginas com SHA e bytes iguais ao legado; runtime explicitamente ausente e publicado; histórico após cancelamento; prova one-shot/clone/root/request/generation; ausência404; erros400/409; sessão expirada/logout/fence; schema desconhecido; ausência de escritas.
- Novos5 operacionais:0017 conserva auditorias;0018 consulta chunks sem integrity_check global; FD6 revogado durante observe impede retorno; POST HTTP/FD7 e retry do UUID retornam a mesma resposta sem novas reservas/journal/auditorias globais; expiração durante observe retorna401, concorrente503 e retry autorizado posterior preserva cabeça/reservas.
- Regressão15: domínio3, controles operacionais4 (incluindo confirmação perdida/reconciliação e HTTP), replay readset5 e replay operacional3.

Package coordinator19/19, lint/typecheck e git diff --check PASS. Logs `/tmp/posta-queue-result-{package,lint,typecheck}.log`. Não foi duplicada a suíte geral do parent; um novo gate convergido fica pendente após QA.

Tentativas iniciais: extração do export de merge incompleta foi corrigida antes da rodada Node22. Duas expectativas de fixture foram corrigidas: consultar gateway exige transação e campanha publicada não permite edição editorial. A contraprova409 usa campanha legada editável por mutação normal, preservando a guarda publicada. Nenhum exercício de captura/ledger anteriormente bloqueado foi executado. Nenhum processo permanece vivo.

## Limites e promoção

O catálogo de índices não mudou neste recorte; não há indexCatalogHash adicional. A geração selecionada ainda precisa conter os índices introduzidos anteriormente pelo replay. Pins0016/18, plano selado0013 e seleção produtiva continuam preservados/fechados.

Não foi executado benchmark neste recorte. Ler a entidade e reconstruir o resultado inteiro continua O(bytes da entidade) por chunk; os testes não demonstram AC9 nem disponibilidade sob carga. GET report continua integral e precisa desenho próprio para visibilidade/feedback/multiplicidades; contadores conservadores de quota não equivalem ao relatório. Hashes de dez fontes/testes e dependências congeladas estão em queue-result-readset-20261203-hashes.json e .sha256. QA independente, gate geral e medição coordenada permanecem pendentes.
