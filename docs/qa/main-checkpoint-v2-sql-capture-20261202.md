# Captura SQL com trusted_schema desativado — 02/12/2026

Story 1.2, ADR019, recorte @data-engineer. [Hashes](main-checkpoint-v2-sql-capture-20261202-hashes.json). Esta implementação substitui a incompatibilidade de captura UDF registrada no relatório anterior; não constitui aceite de V3/AC9.

## Mudança e fronteira

`main-checkpoint-v2-capture-codec.mjs` gera expressões SQL usando apenas `typeof`, `hex(CAST(... AS BLOB))`, `json_array`, `length` e `coalesce`, comprovadas innocuous no Node22.23.5. JSON carrega somente tags e hex, jamais converte dados da aplicação em JSON number nem interpreta JSON fornecido por ela. Aridade é agrupada em 64 elementos e profundidade limitada. O decoder exige JSON canônico, tags válidas, hex maiúsculo/par, quantidade exata de células, inteiro decimal int64 canônico e orçamento; reconstitui o framing tipado V1. REAL é recusado no próprio trigger, inclusive `-0.0` e infinitos, sem normalização silenciosa.

`main-checkpoint-v2-change-capture.mjs` mantém `trusted_schema=OFF` e `recursive_triggers=ON`. Triggers OLD/NEW SQL puros registram sequência, nonce do scope, schema main, tabela, digest do shape, operação, imagem e bytes canônicos no ledger. O singleton privado `posta_main_v2_capture_scope` contém nonce, limites, contadores e estado live. Begin exige ledger e scope vazios; SQL recusa escrita sem permit live. Cada evento confere orçamento por `RAISE(ABORT)`, independente de política externa IGNORE/REPLACE, e atualiza contadores na mesma transação. Consume exige capability original, nonce/shape/ordem/totais exatos, reconstitui bytes e limpa ledger/scope antes de atualizar árvore/índices/journal no commit do executor.

Abort/close não apagam eventos nem assumem fence perdida; quando ainda cercados, revogam o permit SQL. Evidência pendente impede reabertura. O dono continua responsável pelo rollback/contenção quando a fence não permite agir. Contadores acompanham rollback de statement/savepoint; agora contam eventos sobreviventes, não tentativas revertidas. O domínio privado deve continuar limitando tentativas e trabalho.

**Autorização aprovada pela arquitetura:** Node22 não possui `setAuthorizer`. A fronteira implementada é a conexão exclusivamente privada do coordenador e o `transactionScope` existente, com allowlist exata de SQL/fase/método, que não admite ledger/scope/DDL/PRAGMA. Fence é conferida antes/depois de cada statement e antes do commit. Não foi inventado um authorizer SQLite nativo nem relaxado trusted_schema. Um detentor do DB bruto, processo externo privilegiado ou atacante de arquivo está fora dessa capacidade: contenção física e auditoria completa continuam obrigatórias.

O catálogo inclui schemas/triggers exatos. Dados transitórios do scope, assim como o ledger, são excluídos do multiconjunto de aplicação; abertura exige ambos vazios. SchemaHash/root migratória mudaram e devem ser construídos novamente a partir da cópia V1. Não há migração automática de um antigo layout V2 para o novo em geração ativa.

## Evidência

- Probe real Node22 com trusted_schema OFF: funções innocuous e trigger de **2.000 colunas** PASS; texto inválido UTF-8/NUL, BLOB, NULL e int64 preservados. Codec possui três testes próprios, incluindo entradas malformadas/limites/REAL.
- **61/61 dirigidos Node22 PASS**, container sem rede, memória limitada: captura, codec, gateway/executor/crash/recovery, QA independente de 510 colunas/órfãos, índices/read-set/multiprova e regressões V1. Log `/tmp/posta-sql-capture-node22.log`.
- Teste de capability do executor recusa DELETE do ledger/scope, INSERT de permit, PRAGMA trusted_schema ON e fence revogada antes de escrita. Captura testa PK NULL/duplicatas, generated, cascatas/FK, triggers reais 0010, ambas evicções REPLACE, savepoint/rollback, budgets sob IGNORE/REPLACE e supressão/adulteração de eventos.
- `npm run lint` PASS (6 infos preexistentes); `npm run typecheck` PASS. `npm test`: **1864 testes, 1846 PASS, 18 skips, zero falhas**. Logs `/tmp/posta-sql-capture-{lint,typecheck,full}.log`.

## Correções de read-set feitas no mesmo intervalo

QA independente identificou três contratos, corrigidos e rechecados em seu [relatório](multiproof-readset-v2-independent-20261202.md): `complete` no read-set só vale sem cursor e sem next; `rangeExhausted` indica apenas fim da paginação. Cursor do read-set passa a vincular também `primaryRoot`, para rejeitar continuação após mudança só de multiplicidade. Literais que sofreriam conversão de afinidade SQLite são recusados, em vez de produzir falsa ausência (INTEGER para coluna TEXT, TEXT para INTEGER/NUMERIC; campos REAL indisponíveis). Os dados legados mantêm todos os tipos; não houve normalização das linhas. As duas APIs iniciais de paginação de agenda mantêm sua semântica própria de fim de página e contagem unitária.

A revisão independente da captura SQL ainda é pendente. Loader/selos/handover estão em trabalho paralelo; o verifier conserva leitura integral até todos os leitores de decisão serem portados. Benchmark 10k/15k e concorrência, contador de quota e publicação limitada continuam pendentes. Nenhuma AWS, seleção produtiva ou envio real foi executado neste recorte.
