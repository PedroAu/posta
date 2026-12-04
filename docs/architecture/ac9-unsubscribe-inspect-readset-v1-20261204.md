# AC9 — contrato fechado do readset unsubscribe.inspect V1

Decisão @architect de 04/12/2026 sobre `bb2aeb3`, [Story 1.2](../stories/1.2.story.md), AC9, e [candidato corrigido](ac9-operational-readsets-candidate-20261204.md). **GO arquitetural para iniciar implementação local exclusivamente de `intake.unsubscribe.inspect` só leitura, conforme este contrato.** Não promove o status global da story, não aceita AC9 e não seleciona geração produtiva. Relatório, controle novo e cleanup conservam auditoria integral. QA independente e gates do candidato implementado precedem integração.

## Admissão, schema e catálogo exatos

- Reusar exclusivamente um gateway V2 original já admitido pelo contexto main, mesma conexão, geração/anchor/seleção e sessão FD6 normal; nunca criar gateway por parâmetros do request.
- Fastpath só quando `checkpointBusinessCatalogueHashV2(db) === REVISION_IDENTITY_SCHEMA_PINS.target`, valor **73448b5fa1f7817f11bb7e3cf4f335429775e4da535b9c798aeea03ec942e4af** (0018 completo). Isso fixa tabelas, colunas, constraints, triggers, índices SQL e a variante de `posta_visible_jobs` definida em `campaign-queue-controls-schema.mjs`. Não admitir por número de migration, existência de tabela ou hash apenas da view.
- O source **6176f4d931ee3bfd62abcd97ca979554c06a21456e7fe5b012ddea116c08bf29** (0017 exato) usa o caminho integral existente. Contexto legado sem gateway V2 continua no caminho integral já admitido. Outros schemas V2 não são admitidos por esta fatia:503, sem presumir ausência/sucesso.
- Catálogo de índices autenticados é **o catálogo integral atual**, produzido pelas definições pinadas de `schedule-index-catalogue-v2.mjs` e `readset-index-catalogue-v2.mjs`, incluindo todos os índices existentes. Não criar, remover ou reordenar definições. `indexCatalogHash` é HMAC dependente de chave/identidade/definições, portanto não existe um único literal universal. Comparar o valor derivado/verificado pelo gateway com a geração já selecionada e mantê-lo igual nas duas fases; nunca aceitar hash vindo de HTTP nem acrescentar índices durante runtime.
- Índices requeridos desta operação: `read_jobs_token_v1(jobs.token, secret=token)`, `read_staged_job_v1(campaign_schedule_staged_jobs.job)`, `read_staging_id_v1(campaign_schedule_staging.intent_id)`, `read_materializations_v1(campaign_schedule_materializations.intent_id)` e `read_schedule_audit_v1(campaign_schedule_audit.intent_id,action)`. A ausência de qualquer índice no target0018 ou divergência de catálogo/schema/root é503, **não fallback**. A física e os objetos internos de checkpoint/captura/journal seguem os validadores existentes; não são dispensados pelo pin business.

Nenhuma mudança de schema/catálogo é necessária para esta fatia; uma futura mudança exigiria sua própria seleção/rebuild. Novos módulos e mudança do bundle do coordenador requerem pins de código/release usuais, sem alegar seleção operacional já feita.

## Consulta e dependências da projeção

Oráculo atual: `inspectPublicTokenInSnapshot`, que executa `SELECT id,tenant,token FROM posta_visible_jobs WHERE token=? AND mode IN ('smtp','ses','ses-test') LIMIT 2` e retorna apenas `{found:boolean}`. Request original capturado pelo parser existente: operação exata, UUIDv4, session vazia e token não vazio até1024 bytes. Não há sessão de usuário, ator, campanha ou tenant fornecidos pelo caller; token é o único critério público. Não adicionar autenticação de usuário nem alterar erros400/503.

Provar **todos** os jobs do prefixo secreto do token (TEXT/BINARY exato), sem filtro inicial pelo tenant. O processamento de ocorrência usa somente células/linhas autenticadas pelo gateway, jamais uma consulta final à view sobre linhas físicas ainda não cobertas. Conservar imagens canônicas e tipos; não normalizar Unicode, case, bytes ou IDs. Decodificar só os campos necessários; campos editoriais não influenciam o resultado. Tipos/encodings não implementados de forma exata resultam503, não conversão ou ausência. Comparações SQL com NULL nunca viram igualdade JS entre dois nulos; inteiros são comparados sem arredondamento.

Para cada job em modo permitido, construir a projeção de visibilidade:

1. Join completo `b.job = j.id` pelo índice staged_job. Se `j.id IS NULL`, a igualdade SQL não encontra binding: usar a linha nula do LEFT JOIN, sem consultar prefixo `NULL` como se fosse igualdade. Se o conjunto b é vazio, há uma ocorrência nula de b; caso contrário conservar todas as ocorrências/multiplicidades.
2. Para cada b, LEFT JOIN completo `h.intent_id = b.intent_id` por staging_id, com a mesma semântica de linha nula em ausência. Não confundir join vazio com autorização de publicação.
3. Uma combinação passa somente quando `(b.job IS NULL AND j.status != 'staged')` **OU** todas as condições forem verdadeiras: `b.tenant=j.tenant`, `b.contact=j.contact`, `h.tenant=j.tenant`, `h.campaign=j.campaign`, `h.state='published'`, existe m com `m.intent_id=h.intent_id`, `m.tenant=h.tenant`, `m.campaign=h.campaign`, `m.revision=h.revision`, `m.job_count=h.total`, e não existe auditoria com `intent_id=h.intent_id AND action='cancel'`. Provar m pelo intervalo materializations e cancel pelo intervalo schedule_audit com os dois componentes fixos. Para a primeira fatia, consumir integralmente cada intervalo consultado, inclusive EXISTS positivo; evita introduzir atalhos de prova adicionais.
4. Multiplicidade de cada combinação de LEFT JOIN multiplica a de j, b e h; EXISTS/NOT EXISTS de m/a é booleano, **não** multiplica resultados. Somar ocorrências visíveis, sem deduplicação por id/token. Pode saturar a contagem em2 para rejeitar ambiguidade sem overflow; não inferir quantidade1 por unicidade declarada em schema sem a prova de multiplicidade física/primária.
5. Zero ocorrências após exaustão completa retorna `{found:false}`; exatamente uma exige id string não vazio, tenant string e token exatamente igual ao pedido, como o helper histórico. Retorna `{found: tenant === anchor.tenantId}`. Duas ou mais ocorrências geram503, inclusive se de tenants diferentes. Portanto, um job de outro tenant sozinho produzfalse; um local e outro estrangeiro produzem503.

**Redução de dependência justificada:** `campaign_queue_control_state` só modifica a coluna projetada `status` no CASE da view. O lookup não seleciona nem filtra esse status, e esse CASE não altera joins/cardinalidade/WHERE. Logo, o controle de fila não é readset desta projeção. Em particular, campanha cancelada pelo controle não deve esconder seu token de descadastro. A auditoria `cancel` de **intenção**, em contraste, integra o WHERE e deve ser provada. Esta redução é específica da projeção pinada: não pode ser reutilizada para relatório ou cleanup. Testar explicitamente a diferença entre os dois cancelamentos. Não adicionar predicados de runtime como `h.staged_count=h.total`, vínculo com intents, `m.mode=i.mode` ou aprovação: não existem no WHERE desta view e mudariam o oráculo.

## Paginação, ausência e multiplicidade

Usar `pageMainCheckpointV2ReadSet`, com páginas até128 e cursor original emitido pelo gateway. Cada intervalo inicia sem cursor; seguintes usam exclusivamente o nextCursor anterior, na mesma conexão/raiz/índice/prefixo/namespace. Registrar cursores consumidos para recusar repetição/ciclo. Não intercalar nem aceitar cursor do request. Fazer prova primária/física e usar `item.count`/cardinality; a lista de imagens distintas não é a lista de ocorrências.

`complete` atual só é true para a primeira página que termina; páginas seguintes podem ter `complete=false` e `rangeExhausted=true`. A completude do intervalo é estabelecida pelo início sem cursor, encadeamento verificado de **todas** as páginas, e página final com `nextCursor=null`/`rangeExhausted=true`. Um terminal isolado, cursor omitido, página vazia com continuação ou prova truncada nunca comprova ausência/único resultado. Limites maxRows/maxBytes do gateway continuam; excedente ou falta de suporte503, sem resultado parcial. Pode encerrar cedo somente ao provar pelo menos duas ocorrências visíveis e falhar503; nunca responderfalse/true por uma página inicial. Provar sem cache persistente; cardinalidades/células seguem limites e representação exatos existentes.

## Duas fases, exclusão e prova original

Em `executeOperationalPublicTokenLookup`, conservar `domainBusy`, rejeições operationBusy/recoveryRequired, supervisor mode normal e verificações da sessão. Não introduzir grant/scope de escrita para lookup.

1. Primeira transação de leitura: head indexado original, admissão de schema/catálogo, prova completa do lookup, fence e root final. A prova opaca local é WeakMap e vinculada à conexão/gateway original, anchor/geração/tenant, request completo, schema, catálogo, version/position/commitment/snapshot, resultado e transcrição de consultas/linhas/multiplicidades/ausências. Recibos e token nunca atravessam FD7/log; qualquer hash de transcrição fica privado.
2. Fechar transação, mantendo exclusão de domínio; executar o `observeHead` atual. Falha de transporte ou estado remoto diferente de RESPONSE_RECEIVED/CONFIRMED mantém503/recoveryRequired como hoje. Nada de cache de root como substituto de linhas.
3. Nova transação: revalidar sessão/fence e identidade; exigir mesmo head, schema e catálogo; reconstruir **todas** as provas e a projeção a partir do início de cada intervalo. Consumir prova anterior one-shot e comparar resultado/transcrição canônica, não apenas boolean found. Checar head/root final e fence antes de fechar a transação e antes de responder. Revogação/desconexão/divergência não usa fallback.
4. Fechar todas as marcas/provas em sucesso ou erro. Não manter transação aberta durante observeHead; não reutilizar token de lote/cursor/prova após await. O objeto externo de comparação privado pode atravessar await, mas não autoriza acesso sem reproof.

Para evitar repetir snapshots globais por cada busca, é permitido criar **dispatcher síncrono específico desta operação** no gateway, seguindo `withMainQueueResultReadBatch`: sem callback/SQL do caller, token revogável de tipo próprio, sem nesting ou scope mutável, snapshot/counters/data_version/fence antes/depois, recusa Promise/thenable e revogação em finally. Não ampliar o dispatch queue.result para aceitar operação pública nem transformar snapshotVerified/readSetVerified globais emtrue.

Fallback somente por classificação explícita anterior à prova: V1 já admitido ou source0017 exato. Manter o fluxo integral, exclusão, observeHead e revalidação históricos. Não capturar exceções de proof/missing índice/corrupção/tipos do target0018 e convertê-las em fallback ou `{found:false}`.

## Testes e limite de aceite

- Equivalência com consulta SQL original em cópias/fixtures0018: ausente; local; tenant estrangeiro; modo local/permitido/desconhecido; jobs legados; idNULL; binding ausente/presente; staging building/blocked/published; m ausente/divergente/existente; cancel de intenção; cancel de controle; NULL/storage types; multiplicidade de j/b/h versus EXISTS m/a. Se constraint canônica impedir um vetor impossível, testar o avaliador puro em separado e a rejeição de drift do schema; não afrouxar o pin para forçar o caso.
- Páginas com128/129 itens em fixture do gateway/avaliador e múltiplas páginas; cursores trocados/repetidos/truncados; última página isolada; duas ocorrências visíveis após muitos candidatos invisíveis; duplicação física e folha divergente. UNIQUE token do schema0018 normalmente limita a busca válida; isso não dispensa provas adversariais nem autoriza tratar item count como1.
- Provas falsas, marca de outro gateway/request/tenant/anchor, reuso one-shot, mudançafísica/root/schema/catálogo entre fases, UNKNOWN remoto e fence revogado nas fronteiras. Contagem de rebuild confirma caminho0018; source0017 confirma **duas auditorias integrais** no fluxo histórico. Outros schemas e índice ausente0018 falham503.
- Mutar dados de controle da campanha entre avaliações isoladas mantendo dados de visibilidade equivalentes não muda resultado; mutação entre fases da mesma chamada deve falhar por mudança do head mesmo quando o boolean seria igual. Nenhuma leitura pública deve retornar token/id/PII, persistir descadastro, gerar ACK/grant ou alterar journal/domínio.
- Teste via contexto e executor/FD6 reais da fixture, não só mocks do helper; manter regressões queue.result/replay, report/control/cleanup integrais e gates lint/typecheck/test/build. Medir depois com topologia separada comparável e várias rodadas. AC9 ainda requer grande audiência/jobs e sondas concorrentes durante materialização/publicação; esta fatia não satisfaz o critério por si.

## Fontes fixadas para esta decisão

SHA256 dos bytes em bb2aeb3 (evidência documental, não substitui pin runtime):

| Arquivo | SHA256 |
| --- | --- |
| `server/campaign-revision-identity-schema-compiled.mjs` | `8923e8ef0c0642c0cf9a27dc7db12f371428f8eeb94322f9f5025c4081458b99` |
| `server/campaign-queue-controls-schema.mjs` | `ffddc41a119fa4d5101637bda37d8e66f2029e3ac927607482d345de6c87da9d` |
| `server/intake/readset-index-catalogue-v2.mjs` | `4048c3ec46dcb42a33fb659c3ad68b5c1369ca37d2a914f3e5778606167c9318` |
| `server/intake/schedule-index-catalogue-v2.mjs` | `d0fdcac4006fb12a8a6d7e282ebad82eaf8d205bc8e63cd7b797f10b2d2cd3a8` |
| `server/intake/operational-public-token-domain.mjs` | `842f4087f02e254f5e62df839de142ebfe27510b590b162ac64e6e801d5e8a5b` |

Revisão desta entrega: leitura de fontes/ADR/Story e `git diff --check`; sem testes de código, AWS, base real ou envio. GO refere-se a desenho e início de implementação local, sujeito à revisão QA deste contrato e da implementação antes de integrar.
