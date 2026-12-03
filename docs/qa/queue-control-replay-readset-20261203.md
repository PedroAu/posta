# Replay readonly de queue.control — 03/12/2026

Recorte aprovado por @architect para **consulta de um controle histórico já concluído**. Nenhuma ação é repetida: não há provider check, cleanup, reserva, journal, contador ou mudança de campanha nesse retorno. Primeiro controle, queue.result, queue.cleanup e queue.report preservam os caminhos integrais. Sem AWS/envio, benchmark novo ou promoção produtiva.

## Diagnóstico e limite do recorte

O benchmark anterior de publicação0018 levou219,676s em129 e manteve falhas nas rotas reais. A leitura dos resultados mostrou9 POSTs de controle:6 tentativas repetidas;5 posteriores a resposta200 completa anteriormente observada, e essas5 falharam depois. Isso justifica estudar o custo de retries, sem inferir por UUID que todas as falhas tiveram commit anterior.

`executeOperationalQueueRequest` fazia duas reconstruções integrais antes de `inspectQueueControl` retornar um resultado já existente. Esse ramo lê a operação histórica, confere tenant/actor/campaign e fingerprint e retorna metadata, sem depender da campanha corrente. O helper puro `inspectCompletedQueueControl` agora é compartilhado pelo ramo legado e pelo novo leitor para preservar essa semântica.

**Limite HTTP importante:** o adapter POST sempre consulta queue.result em blocos2048 depois da metadata. Esses blocos ainda reconstroem o resultado editorial, verificam base_digest/result_keys/digest/bytes e continuam com auditorias integrais. O ganho potencial deste recorte não é a eliminação de todas as auditorias de um POST. Relatório também continua integral; os contadores de quota existentes não substituem suas categorias/feedback e visibilidade.

## Provas e admissão

Novo índice fixo `read_queue_operation_id_v1` sobre `campaign_queue_control_operations(operation_id)`, usando os mecanismos tipados, rowHMAC, multiplicidade e provas de faixa/ausência existentes. Somente catálogo de negócio integral0018 exato admite o caminho rápido. Catálogo0017 exato é legado reconhecido e usa o caminho integral; catálogo desconhecido ou prova inválida fecha. Um índice ausente em0018 não representa ausência de operação nem permite downgrade.

O módulo privado prova sessão (índice HMAC do token), usuário e tenant sob a mesma raiz; exige owner/demo/tenant válidos, identidade do ator e expiração corrente. Prova a linha INTEIRA da operação com cardinalidade1 e multiplicidade1. Ausência comprovada retorna ao caminho integral para a ação original. Não há aceitação de objeto plain, UUID isolado, SQL/callback ou boolean vindo da requisição como prova.

A capability opaca WeakMap prende conexão/gateway, root, request exato, owner/tenant, usuário e imagem canônica inteira da operação. Após observeHead CONFIRMED, o contexto confere novamente head/version/commitment/root, FD6 e emite uma segunda prova completa. OLD inteiro deve coincidir, inclusive campos de progresso de cleanup. Capability é consumida uma vez e revogada no finally; cópia do objeto não é válida. Sessão também é revalidada ao fim da leitura para não devolver usuário já expirado. Após a prova, a cabeça é cotejada novamente e o supervisor é checado antes do retorno.

Erros históricos preservados: operação de outro tenant/ator/campanha404; fingerprint divergente409. action/confirmName/expectedVersion são comparados ao fingerprint original, não à versão atual da campanha. Status retornado é histórico; replay de resume não envia nem consulta provedor. Em cancel, cleanupPending permanece true nesse endpoint mesmo quando cleanup_done1, como no legado. queue.result e cleanup mantêm sua semântica própria, sem abreviação.

## Verificações concluídas

**21 casos distintos Node22/Linux PASS, sem skips:**

- Dirigidos iniciais10/10: domínio legado3, operacionais replay3, readset4. Log `/tmp/posta-queue-replay-directed.log`.
- Rodada final15/15: readset ampliado5, controles operacionais legados4, sessão4 e QA sessão2. Quatro casos readset se sobrepõem à primeira rodada; não somamos como25. Log `/tmp/posta-queue-replay-regression.log`.

Cobertura nova: resultado histórico após outras ações, cleanupPending legado, uma única operação, ausência comprovada, campos alterados, outro ator404, logout/expiração/owner/demo/tenant, OLD alterado por cleanup, root divergente, cópia de capability recusada e desconhecido fechado. Operacionais:0018 lê operação antes/depois observe sem integrity_check global;0017 mantém pelo menos duas auditorias. Ambos retornam resultado idêntico sem reserve/journal extra. Revogar FD6 durante observe impede a resposta e mantém a mesma cabeça. Controle de simulação e HTTP legados, histórico em chunks e recuperação de confirmação perdida foram reexecutados na regressão.

Package coordinator19/19, lint/typecheck e diffcheck PASS. Logs `/tmp/posta-queue-replay-{package,lint,typecheck}.log`. A primeira contraprova de catálogo esperava status503, mas o gateway fechou antes com sua exceção de schema; corrigiu-se somente a expectativa do teste para exigir recusa, sem mudar produção. Nenhum exercício de captura/ledger bloqueado anteriormente foi executado. Nenhum processo permanece ativo.

## Compatibilidade e pendências

Extrair `checkpointBusinessCatalogueHashV2` apenas reutiliza o cálculo anterior; pins de publicação/initial/batch0016/18 e plano selado0013 permanecem intactos. O índice novo altera indexCatalogHash/root para schemas com a tabela de operações, inclusive0017: exige nova cópia/reconstrução, geração e seleção, nunca reindexação de uma geração ativa. O caminho rápido permanece parte da composição privada e não é autorização operacional externa.

Pendentes: QA independente destes sete hashes, gate geral convergido e benchmark coordenado futuro. A seleção produtiva permanece fechada. O último resultadoHTTP foi preservado e não se atribui melhoria de AC9 a estes testes funcionais.
