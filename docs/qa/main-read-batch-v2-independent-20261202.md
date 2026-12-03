# QA independente — lote de leituras V2, 02/12/2026

Story1.2/ADR019. **7/7 dirigidos Node22 PASS**: quatro testes do implementador e três novos testes QA. Biome do novo arquivo PASS. [Hashes deste recorte](main-read-batch-v2-independent-20261202-hashes.json). Os nove arquivos do manifesto `main-read-batch-v2-20261202.sha256` conferiram integralmente durante a revisão.

## Contrato revisado

O entrypoint aceita somente dispatch fixo `schedule-materialization`, argumentos capturados como plain-data e uma guarda adicional. Não recebe callback de SQL/produção de dados. O handler recebe o banco privado pareado ao gateway e token WeakMap original do lote ativo. Preparação e aplicação abrem lotes separados. A guarda adicional não substitui a fence privada.

Fotografia de schema/raízes é calculada antes e depois, vinculada ao receipt autenticado; dentro do lote, `snapshotForRead` reaproveita apenas essa fotografia. Provas de faixa, folha primária, multiplicidade e comparação física permanecem. Estado transacional/fence e `total_changes`/`data_version` são conferidos durante as leituras e na saída. Handler síncrono, sem await/yield; resultados promise/thenable são recusados. `finally` revoga o token e limpa o lote inclusive após exceção.

Os leitores retornados conservam closures, mas não sobrevivem à revogação. Não podem ser revividos pela existência de um novo lote no mesmo gateway. Mutação begin/finish/abort e dispatch reentrante são recusados enquanto um lote está ativo. Fechamento do gateway continua irrevogável; não é uma operação de leitura normal.

**Precondição ainda privada:** o comentário do entrypoint diz que um scope de escrita só pode fazer batch antes de qualquer write de domínio. O código do batch não compara o contador ao início da mutation; ele estabelece seu baseline ao entrar no próprio batch. A ordem é satisfeita pelo caller atual de `applyScheduleMaterializationV2`, que lê antes de escrever. Portanto esta QA não apresenta essa precondição como garantia geral da API contra composições futuras. O responsável confirmou essa fronteira e recomendou reforçar o guard de início do scope em outro recorte. Não foi feita manipulação de ledger/capture para exercitá-lo.

## Contraprovas próprias

`tests/qa-main-read-batch-v2.test.mjs`:

1. Lotes sucessivos preservam raiz e total_changes, não criam jobs e não reativam os leitores do lote anterior. Leitores one/audit/members retidos recusam uso depois da saída.
2. Guarda que lança, retorna false/número/thenable ou Promise não produz decisão. O thenable não é invocado. Após cada erro, um lote válido funciona no mesmo receipt/root, sem scope de publicação residual. Callback adicional é recusado antes de ser invocado.
3. Dentro de uma mutation legítima ainda vazia, dispatch reentrante e begin/finish/abort são recusados. O lote externo continua válido; depois da saída, finish da mutation vazia preserva a raiz e novo lote funciona.

O teste existente com duas conexões WAL foi repetido: total_changes é local e data_version permanece igual enquanto a transação retém a fotografia antiga, mudando depois do COMMIT. Logo esses indicadores não provam exclusão de outro writer. A posse exclusiva da conexão/arquivo, o supervisor, a fence e a auditoria física continuam necessários. Não foi alegado um authorizer SQLite nativo.

Cursores passaram a corpo versão3 e `queryContext`; o código exige versão3 e contexto/limites/MAC consistentes. Raízes e páginas continuam versão2. A substituição mecânica no teste QA anterior não removeu suas asserções; o empacotador do implementador usa a mesma política restritiva. Cursores antigos precisam reinício explícito, sem fallback de parsing.

## Evidência e desempenho

Comando executado:

`docker run --rm --network none --pids-limit 32 -v /Users/pedroaugusto/Documents/Pedro/Emails:/workspace:ro -w /workspace node:22.23.5-bookworm node --test --test-concurrency=1 tests/qa-main-read-batch-v2.test.mjs tests/main-read-batch-v2.test.mjs`

Log `/tmp/posta-qa-read-batch-v2.log`: sete PASS, zero falhas/skips, cerca de2,56s. Nenhuma suíte geral foi duplicada durante trabalho paralelo em compact/backfill. Esses módulos novos não integravam o handler deste snapshot.

Conferidos os hashes do script e JSONL antes/depois, e os números apresentados no [relatório de implementação](main-read-batch-v2-20261202.md). Para129 destinatários, o atraso observado no primeiro lote passou de17.493,132ms para6.346,490ms; publicação de497,214ms para130,287ms. Cardinalidade visível final foi129, e o cenário3 terminou com3. Isto é comparação diagnóstica: IDs/tempos variam e a carga paralela do host diferiu. Não é teste controlado de SLA nem estimativa estatística de p95 de produção.

O script exclui RPC de autoridade, auditoria integral de readset e sondas HTTP de sessão/descadastro/webhook/controle. A fence da fixture não reproduz inspeções reais do supervisor. Não há workload10k/15k. O primeiro lote ainda bloqueia o event loop por segundos; isso não permite inferir resposta do watchdog, continuidade da supervisão ou limite de latência operacional. O watchdog externo tampouco comprova que o event loop permaneceu responsivo.

## Limites do aceite

Sem novo defeito funcional confirmado nos comportamentos testados. O registro da precondição de ordem acima permanece aberto para eventual enforcement/documentação mais estrita. Aprovação monolítica, full-readset e consumo dos deltas continuam com custos importantes. **AC9, admissão V3/scheduler em produção, supervisão integrada sob carga e envio real não são aprovados por este recorte.** Nenhuma ação AWS, seleção produtiva ou exercício QA anteriormente bloqueado foi executado ou contornado.
