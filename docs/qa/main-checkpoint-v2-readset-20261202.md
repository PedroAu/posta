# Índices, multiprova e read-set V2 — 02/12/2026

Recorte @data-engineer da Story 1.2/ADR019. Complementa a QA independente dos índices iniciais, sem substituir seu snapshot. [Hashes deste recorte](main-checkpoint-v2-readset-20261202-hashes.json).

## Implementação disponível

Os índices `revision_members_v1` e `schedule_intents_v1` usam treap autenticada por HMAC, ordem BINARY UTF-8, provas de faixa com fronteiras e cursor ligado à raiz do índice. Cada página vincula essa raiz à raiz global atual fornecida pelo dono do head autenticado. Alteração em outro índice/tabela não invalida o cursor; alteração do índice consultado exige reinício. Intenções terminais continuam fisicamente indexadas. O tenant no cursor de membros não prova ownership da revisão: o domínio deve provar esse vínculo.

A multiprova primária deduplica folhas e ancestrais de um lote, consulta fronteiras em comandos IN limitados a 512 e reconstrói uma única raiz autenticada. Pedidos preservam ordem e multiplicidade; folhas ausentes também têm prova. A API atual limita o lote a 256 (igual ao teto das páginas), sem yield dentro de transação. Após await o dono operacional precisa rever head/fence/boot.

`readset-index-catalogue-v2.mjs` declara 26 índices fixos derivados das consultas reais. Tabelas/campos ausentes de bancos legados não ganham índice e consultas a eles são recusadas, nunca interpretadas como ausência. Tuplas tipadas preservam NULL, INTEGER int64, TEXT/BLOB bytes; inteiros têm ordem numérica. O desempate por HMAC da linha representa cada linha distinta uma vez, mantendo contagem real no multiconjunto primário. Captura OLD/NEW altera o índice nas transições contagem zero/positiva; duplicatas e rollback são preservados. O catálogo autenticado inclui versão do codec, transforms e campos/posições.

NOCASE usa equivalência real SQLite: somente ASCII, prefixo anterior a NUL e tamanho original em bytes. A representação transformada conserva o tag TEXT, impedindo colisão com BLOB legado. O payload original permanece autenticado. Token de sessão é chave de igualdade HMAC; o token não aparece na chave do índice/cursor. A linha autenticada continua contendo o valor original para validação interna.

`describeMainCheckpointV2Gateway(cap)` fornece schemaHash/indexCatalogHash sob txn/fence para confronto com anchor V3, sem alegar autoridade remota.

API privada `pageMainCheckpointV2ReadSet(cap,{expectedGlobalRoot,indexId,cells,cursor,limit})` retorna `items[{cells[{name,type,value}],count}], cardinality, complete, nextCursor, indexRoot, globalRoot`. Prefixos são valores SQLite tipados, não SQL. `complete:true` e cardinalidade são obrigatórios para provar ausência/unicidade. NULL em comparação de igualdade solicitada é recusado. Prefixos parciais podem enumerar linhas com NULL nas colunas restantes. Todas as linhas retornadas provam índice, folha primária/contagem e correspondência física exata. Isso ainda não implementa o JOIN da sessão nem a decisão completa de consentimento/publicação.

O preparador V1→V2 passa a retornar `indexCatalogHash`, além de root/schema. `lineage` continua parcial, `migrationLinkComplete:false` e `activationPermitted:false`. Infra deve produzir vínculo/selo operacional completo e nova seleção conforme ADR019.

## Verificação

- 23/23 dirigidos PASS no Node 22.23.5 isolado, sem rede: 7 gateway (inclui crash/recovery), 5 índices integrados, 3 read-set, 2 multiprova e 6 QA independentes de índices. Log `/tmp/posta-readset-node22.log`.
- Read-set prova duplicatas/NULL, transições de multiplicidade e rollback com rebuild independente, ausência, int64 numérico, sigilo da chave de sessão, substituição física e 121 comparações NOCASE contra SQLite, incluindo NUL/Unicode. A extensão mantém os testes independentes sem edição.
- `npm run lint` PASS (6 infos preexistentes na interface); `npm run typecheck` PASS. `npm test`: 1846 testes, 1828 PASS, 18 skips, zero falhas, em `/tmp/posta-readset-npm-test.log`. Houve edição paralela do loader/verifier; 10/10 gateway/read-set foram repetidos após a separação do domínio journal V2 e adição de describeGateway, em `/tmp/posta-readset-handoff.log`.

## Medição e limites

Benchmark sintético `scripts/benchmark-main-checkpoint-v2-indexes.mjs`, Node25, antes da extensão read-set: páginas de 128 sobre 256 membros tinham aproximadamente 235–239 ms; multiprova reduziu para 171–177 ms. Com 64 membros passou de aproximadamente125 para88 ms. Logs `/tmp/posta-v2-index-benchmark.json` e `/tmp/posta-v2-index-benchmark-multiproof.json`. São baselines locais; não representam SLA, produção nem aprovação/reprovação de AC9. Árvores primárias esparsas ainda têm aproximadamente64 mil nós para256 linhas; custo de memória/CPU precisa medição10k/15k e concorrência real de sessão/descadastro/webhook/fila.

O verifier conserva full scan de read-set enquanto leitores de negócio não estiverem completamente portados. Consultas físicas deste novo reader usam as chaves reais, mas schemas sem índice SQLite correspondente podem varrer tabelas; ainda falta benchmark/planejamento de queries. Páginas são síncronas e devem ceder execução entre transações.

**Bloqueio de integração identificado:** loader fixa `trusted_schema=OFF`, incompatível com UDFs usados pelos triggers de captura atuais no Node22. Não foi relaxado para ON. Decisão arquitetural recebida no handoff (ainda não implementada): ledger alimentado por triggers SQL puros com tipo/hex de bytes e canonicalização no consume, com contenção/issuer privado/ledger vazio garantindo writer autorizado. A implementação seguinte deve aplicar guard contra acesso direto ao ledger, scope privado, limites e provar builtins innocuous no Node22 real. V3 não deve ser ativado com captura incompatível.

Nenhum AWS, envio real, seleção operacional ou gate de produção foi executado neste recorte. AC9 permanece aberto.
