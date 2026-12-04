# Story 1.2.1 — QA independente da prova 129 por FD7 `00c6d0f`

Data: 04/12/2026. Revisão em worktree isolada sobre `00c6d0f`; escopo de **fixture Linux sintética** e documentação. Sem AWS, banco do host, integração em main, descadastro, ACK ou envio.

## Vereditos separados

| Gate | QA | Razão e limite |
| --- | --- | --- |
| Integrar este teste/fixture em árvore local | **GO/PASS** | A história 129 é autenticada pelo checkpoint/journal da fixture após restaurar a trigger original; o entrypoint FD7 selecionado retorna `{found:false}` para ausência e falha 503 no 129º registro antes de observar a autoridade. O teste é descartável e não altera código de servidor. |
| Evidência funcional 128+1 exigida pelo AC5 | **GO técnico QA local** | Gateway na mesma raiz entrega 128+1, e a chamada FD7 verifica 129 registros em cada fase (258 preparações de leitura física). O limite sintético é explícito e não representa uma sequência de writes válida do produto. |
| Aceite **formal** de AC5 | **BLOCK neste checkpoint** | Exige revisão convergente @architect/@data-engineer/@qa do `00c6d0f` e gates no commit integrado, além de fechamento do checklist da Story. Esta revisão QA, sozinha, não promove lifecycle nem substitui aceitação PO. |
| AC9 / produção / envio | **BLOCK** | A fixture não mede latência representativa, origem real, demais readsets ou topologia de produção. A Story 1.2 mãe permanece `Draft`. |

## Ordem, contagem e falha fechada

QA inspecionou a sequência do teste: publicar job sintético; fechar o primeiro contexto; iniciar mutação V2; capturar SQL da trigger `campaign_schedule_audit_no_replace`; removê-la só durante 129 inserts; executar novamente **o SQL capturado** antes de `finishMainCheckpointV2Mutation`; verificar o pin business target0018; acrescentar entrada `checkpoint` autenticada por `deriveFreshnessJournalEntryCommitment`; autenticar o novo head; `COMMIT`; fechar gateway/verificador/DB; atualizar apenas o head remoto da fixture; e recarregar o contexto pelos verificadores originais. A alteração de head remoto da fixture exige `POSTA_TEST_SLICE=1` e sequência position+1/version+2. O teste não relaxa schema ou catálogo no contexto recarregado.

Na raiz autenticada atual, `read_schedule_audit_v1` devolve 128 itens e continuação, depois 1 item com `rangeExhausted=true` e cursor terminal nulo; cardinalidade total 129. A SQL original da view retorna zero ocorrências do token. Pelo FD7 efetivo, o primeiro lookup retorna status 200/`{found:false}`, registra uma observação, nenhuma `reserve`, e mantém head e contagem audit. O teste conta **258 chamadas `DatabaseSync.prepare` para a consulta física** da tabela audit: 129 em cada uma das duas provas. Essa contagem não mede diretamente o número interno de páginas do FD7; a inferência de 128+1 vem do gateway na mesma raiz, `consumePages` com `limit:128` e consumo completo nas duas fases.

Na segunda chamada, a instrumentação lança no preparo da consulta física nº 129. A operação devolve apenas erro 503, sem observação adicional nem `reserve`. A falha não vira `found:false`. O `finally` em torno de **cada** chamada restaura `DatabaseSync.prototype.prepare`. QA acrescentou um teste independente que importa o ensaio e, depois do sucesso e do 503, compara a função do protótipo à original e executa `SELECT 1` em novo SQLite; passou. O `finally` externo também fecha canal, sessão, contexto, gateway, verifier e DB, com rollback quando ainda há transação.

As 129 linhas são uma **história adversarial impossível por write normal**: a trigger de não repetição foi contornada só na montagem da fixture. A revisão comprova a leitura selecionada sobre origem autenticada sintética; não prova aceitação de 129 cancelamentos pela aplicação, equivalência da origem P1 ou ausência de qualquer escrita em todas as tabelas. Durante o lookup, os oráculos cobrem head, contagem audit, chamadas remotas e reserva; o ingress/ACK não é exercido por este teste FD7.

## Execuções QA e logs

Em Docker Linux/Node 22.23.5 sem rede externa, `node --test tests/operational-unsubscribe-page129-fd7.test.mjs` passou **1/1**, zero skips/falhas. A bateria final com `tests/qa-unsubscribe-page129-cleanup.test.mjs`, `tests/operational-unsubscribe-effective-selection.test.mjs`, `tests/data-unsubscribe-effective-selection-review.test.mjs` e `tests/architect-unsubscribe-context-review.test.mjs` passou **15/15**, zero skips/falhas, já com os oráculos finais de 258 preparações e erro nº 129. Log: `/tmp/posta-121-page129-qa-combined-20261204.log`, SHA-256 `8ae92287dab9ba82e25f2895000ee3072868a87f78ab898685f53c02e0d2635a`. O teste QA de cleanup inclui o teste principal, por isso ele não foi repetido como arquivo separado na bateria de 15.

QA executou `npm run lint`, `npm run typecheck` e `npm run build` na worktree isolada: **PASS**; lint manteve seis infos preexistentes, zero erros. Logs locais `/tmp/posta-121-page129-qa-{lint,typecheck,build}-20261204.log`. `git diff 00c6d0f^..00c6d0f --check` e `git diff --check` passaram. O relatório do autor registra `npm test` no macOS com 2.346 testes, 2.202 PASS, 144 skips e zero falhas; QA não encontrou log integral versionado desse comando nesta worktree e não o repetiu, pois a nova prova é Linux-only e foi reproduzida após os oráculos finais. O resultado macOS é tratado como relato do autor, não como reprodução QA.

File List QA: `tests/qa-unsubscribe-page129-cleanup.test.mjs`, este relatório e entradas de QA no File List/QA Results de `docs/stories/1.2.1.story.md`. Nenhum arquivo de servidor foi alterado por QA.
