# Migração candidata0018 — identidade referencial de revisão

Data:03/12/2026. Implementação conforme a separação A/B aprovada em `docs/architecture/nota-continuidade-testemunha-projecao-revisoes.md`. Nenhum envio, operação AWS, seleção de geração ou ativação produtiva.

## Comportamento

A nova `campaign_revision_identity` contém somente id/tenant/campaign, com as mesmas afinidades e nulabilidade relevantes da revisão histórica. Seu `id TEXT PRIMARY KEY` permanece nullable. Backfill usa INSERT SELECT, sem passar texto/BLOB pelo JavaScript, sem normalizar, fabricar finalidade ou deduplicar NULLs. O auditor compara multiconjuntos de typeof+bytes hex+contagem, incluindo NUL, BLOB, chaves NULL e multiplicidades; também confere cobertura dos vínculos existentes. A criação legítima de revisão preenche A na mesma transação por trigger; updates/deletes/replacements de identidade continuam recusados.

A FK `campaign_job_approvals.revision` passa a apontar A. As outras três colunas, PK nullable, FK de job e todos os triggers de membership/imutabilidade/contadores são preservados. A cópia temporária de bindings é feita dentro do savepoint e restaurada antes de reinstalar os triggers da tabela; assim vínculos históricos não são submetidos novamente a regras de aprovação atual. Os counters existentes não são recalculados por INSERTs duplicados. `foreign_key_check` é exigido antes/depois. Rollback restaura tabela, FK, rows e catálogo. TEMP de trabalho é removida no sucesso.

B é a projeção existente `campaign_revision_compact`, criada pelo rebuild/auditoria integral anterior. Nenhuma nova projeção redundante ou autorização é emitida. O guard de `intake_revision_purpose` tem CASE lazy: se existe scope compacto, exige A e B exatos, estado não invalidado/draft, validação ativa+page completa, roots/identidades/propósito, header building inicial e intenção não cancelada. B ausente, purpose diferente, fase batch ou invalidação recusam; não caem para o payload legado. Sem scope, o predicado histórico original continua intacto. O próprio scope não é autoridade: os writers produtivos ainda precisam de decisão privada, prova completa e FD6.

## Gates e integração

0018 exige catálogo fonte0017 exato, PRAGMAs foreign_keys/recursive_triggers ativos, scopes transitórios vazios e FKs válidas. `up` usa savepoint e confere catálogo alvo compilado, multiset e FKs antes de liberar. O compilador gera os dois hashes a partir das migrações canônicas. Não aceita faixa de versões nem DDL fornecido externamente.

O rebuild completo V2 executa o novo auditor quando A existe, antes da raiz final; a tabela também participa automaticamente da captura/árvore primária genérica. A janela explícita de compatibilidade do bootstrap passa a reconhecer a pendência0018 e o catálogo validado0018; nenhuma migração é aplicada por essa consulta. Nenhum pin de escrita rápida foi ampliado, nenhum parent full-read foi removido, e o plano selado de migração operacional continua com alvo anterior0013. Preparação/seleção operacional0018 exigem uma etapa separada revisada.

## Validação

- **6/6 Node22/Linux PASS** no teste novo: bytes/tipos/PK NULL duplicadas sem finalidade fabricada; rollback/retry; cópia de bindings e triggers, FK/guard legado; B ausente/inválida e invalidação/fase/purpose; drift de schema antes de copiar; captura indireta normal A+revisão, rebuild independente, rollback/reabertura; fluxo completo de publicação0018 mantendo initial/publish scoped=null e auditoria integral.
- **38/38 Node22/Linux PASS** nas regressões migrations/bootstrap, com expectativas latest atualizadas para0018; cenários explicitamente0016/17 preservados.
- **1/1 Node22** no inventário transitivo, após registro da candidata. **Package coordinator19/19 PASS**, lint/typecheck PASS; lint do último teste também PASS.
- Logs: `/tmp/posta-revision-identity-integration-final.log`, `/tmp/posta-revision-identity-regression-final.log`, `/tmp/posta-revision-identity-package.log`, `/tmp/posta-revision-identity-{lint,typecheck}-final.log`. Todos os processos terminaram. Suíte npmtest geral convergida ainda coordenada pelo parent.

Os casos de guard SQL usam raízes sintéticas sem emitir recibo/autorização operacional. O caso integrado usa gateway de teste e rebuild integral, não supervisor/autoridade externos. Não foram executadas ações sobre internals de captura/ledger bloqueadas em QA anterior. Há evidência funcional de rejeição sem fallback; a prova de que o caminho rápido não lê o payload histórico ainda depende da integração/readset e medição seguintes.

## Pendências explícitas

QA independente desta candidata; índice/readset autenticado para A; seleção exata de schema0018 nos handlers initial/batch, prova das dependências completas e remoção condicionada da leitura histórica; testes de independência do payload e schema que reintroduza dependência; plano selado/projeção de migração operacional; benchmarks de bytes/linhas/audiências. O fallback integral funciona em0018 e foi testado, mas não é o encerramento de AC9. O benchmarkV2 anterior continua com pausas34s/timeouts60s e sem aceite.
