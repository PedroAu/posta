# QA independente — migração candidata 0018

Data: 03/12/2026. Revisão após freeze explícito de @data-engineer, limitada à migração candidata e suas guardas. Nenhum arquivo de produção foi alterado por QA; nenhuma operação externa ou envio foi executado.

## Resultado

**9/9 testes PASS, sem skips, em 3,641 s**, Node 22.23.5/Linux, Docker sem rede e concorrência 1. São seis testes do candidato e três testes independentes. Biome do arquivo QA PASS. Os 12 hashes do handoff coincidiram antes e após a rodada. Nenhum defeito de produção confirmado neste recorte.

Comando: `docker run --rm --network none --pids-limit 32 -v /Users/pedroaugusto/Documents/Pedro/Emails:/workspace:ro -w /workspace node:22.23.5-bookworm node --test --test-concurrency=1 tests/qa-revision-identity-0018.test.mjs tests/campaign-revision-identity-migration.test.mjs`.

Log final: `/tmp/posta-qa-identity0018-final.log`. A primeira rodada foi 8/9 porque o teste QA usava um nome inexistente de tabela de contador; o teste foi corrigido para conferir as três tabelas reais. O log inicial `/tmp/posta-qa-identity0018.log` é histórico, não evidência de defeito de produção.

## Contraprovas independentes

1. Uma edição normal de contato invalida uma revisão e sua aprovação, mantendo o vínculo antigo. Migrar preserva integralmente revisões, aprovações, bindings, jobs e os três contadores. Novo vínculo à revisão invalidada continua recusado. Rollback restaura catálogo/FK e todas essas linhas, inclusive removendo o job inserido na transação de teste.
2. Colisão com uma tabela TEMP do chamador faz a migração falhar depois de começar a transformação. Seu savepoint reverte o DDL parcial, mantém a transação externa aberta, preserva a revisão escrita pelo chamador e não apaga sua TEMP. Remover a colisão permite repetir a migração e confirmar normalmente. Não houve manipulação de internals de captura ou ledger.
3. Em banco temporário em disco, um processo separado executa a migração e termina explicitamente sem COMMIT nem fechamento da conexão. Nova conexão recupera catálogo 0017 e história original. Depois de uma migração confirmada, outra reabertura valida o catálogo 0018 e preserva duas revisões NULL, um ID BLOB, NULs nos vínculos de identidade e payload antigo sem finalidade fabricada. Isso prova recuperação após término de processo, não durabilidade sob falha física de armazenamento.

## Evidência do candidato repetida

Preservação de tipos/multiplicidades, rollback/retry, cópia de bindings e triggers, FK e membership; recusa de drift do catálogo; guard compacto exige B/validação ativa e recusa B ausente, invalidação, propósito divergente e fase batch sem cair no payload legado. Sem scope, o ramo histórico continua válido. O teste de gateway demonstra captura indireta normal da identidade, raiz conferida por rebuild integral, rollback e reabertura. O fluxo completo em 0018 publica com initial/publish sem seleção de fastpath (`scoped=null`), mantendo a auditoria integral.

## Leitura e limites

O catálogo exato 0017 é exigido antes da transformação; FK e recursive_triggers precisam estar ativos, scopes transitórios vazios e vínculos válidos. A cópia dos bindings ocorre antes de reinstalar seus triggers, evitando revalidar história invalidada ou contar novamente os vínculos. A preserva a afinidade e PK nullable da origem, e o auditor compara tipos, bytes e multiplicidade. As guardas históricas impedem trocar a identidade da revisão, enquanto invalidação permanece permitida. O CASE de finalidade seleciona o ramo compacto quando há scope e não usa o legado para sanar B ausente.

A evidência SQL de scope usa fixture com raízes sintéticas e não emite autorização operacional. O gateway integrado também é fixture; não prova supervisor, autoridade remota, seleção produtiva ou plano selado de migração 0018. Ainda faltam readset autenticado de A, seleção exata dos novos pins, prova de dependências e de ausência de leitura histórica no fastpath, e medição de carga. Nenhum benchmark foi executado por QA e **AC9 continua pendente**.

Gates gerais convergidos pertencem à coordenação do parent; esta revisão não repetiu npm test integral, lint/typecheck globais ou ensaios em execução por outros agentes. Nenhuma ação anteriormente bloqueada por revisão automática foi repetida ou adaptada.

File List QA: `tests/qa-revision-identity-0018.test.mjs`; este relatório; `docs/qa/campaign-revision-identity-independent-20261203-hashes.json`; bloco próprio QA em `docs/stories/1.2.story.md`.
