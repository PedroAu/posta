# Story 1.2.1 — revisão arquitetural da composição fca1395

Revisão independente @architect em 04/12/2026, sobre `fca13956b84c9765da5471d60e967c026f3ca3db`, base `6b7f417`. Escopo: [Story 1.2.1](../stories/1.2.1.story.md), [contrato fechado](../architecture/ac9-unsubscribe-inspect-readset-v1-20261204.md) e [relatório do candidato](story-1-2-1-context-candidate-20261204.md). Código revisado preservado; esta revisão acrescenta somente testes e documentação em worktree isolada.

## Decisão

**GO para integrar a composição exclusiva de fixture, não selecionada**, após concordância QA/data-engineer e gates convergidos. A candidata obtém DB/gateway/verifier/client/anchor da marca original do contexto, conserva exclusão, verifica o head completo, refaz as provas depois de `observeHead`, normaliza falhas internas em 503 e não é chamada pelo dispatcher produtivo.

**BLOCK para selecionar o fastpath ou fechar AC3/AC5 neste checkpoint.** Há uma divergência concreta na persistência do sinal `recoveryRequired` em falhas de transporte, descrita abaixo. Além disso, a substituição do caminho público requer patch próprio, testes na seleção efetiva, revisão independente e gates desse patch; remover apenas a guarda de fixture não constitui seleção revisada. Não há aceite de AC9, geração/pin produtivo, ingresso, ACK, grant ou envio.

## Finding A1 — recuperação em falha de transporte

Em `operational-main-coordinator-context-engine.mjs:1087–1089`, a candidata chama `observeHead`, executa `fence()` e somente depois marca `state.recoveryRequired` para resposta não confirmada. O cliente branded em `operational-v2-dispatch-client.mjs:254–267` transforma uma exceção de transporte em UNKNOWN, mas também invalida bindings e marca `channelBroken`. Assim, `state.check()` dentro do fence lança antes da atribuição do latch. A mesma precedência impede atingir a atribuição quando o cliente é invalidado enquanto se espera a resposta.

Contraprova local: callback de transporte lança; primeiro lookup retorna503; **segundo lookup, antes de qualquer chamada de status/close, também retorna503 e não observa novamente a autoridade**. Essa segunda chamada já fecha o contexto ao falhar sua admissão; depois, `context.status()` também lança por contexto/material de migração fechado. Se status for chamado antes da segunda tentativa, lança por cliente inválido e causa o fechamento. Portanto, a contenção existe e não foi encontrado sucesso indevido; o problema é a garantia de latch/reconciliação descrita pelo contrato e pelo relatório, não um bypass de autoridade.

Decisão: **corrigir explicitamente a composição antes de seleção**, sem enfraquecer o contrato. Encapsular somente o await de observação: exceção marca `state.recoveryRequired=true` e falha; resposta ausente/não confirmada também marca o latch e falha; manter o fence antes da observação e executar o fence posterior antes de usar qualquer resultado confirmado ou abrir a segunda transação. Conservar a normalização503 e o fechamento da prova em finally. Esse tratamento não autoriza continuar com cliente inválido nem dispensa nova admissão/recovery.

Não usar `context.status().recoveryRequired` como oráculo do latch mutável: o status em `:564–578` usa a resposta remota inicial capturada no loader, enquanto o estado mutável é criado em `:588–601`. Além disso, status fecha o contexto se check falhar. Provar a correção com observação restrita à fixture do estado/ordem privada, ou contraprova equivalente, sem expor capability, DB ou material sensível na interface operacional. A revisão não amplia o escopo para corrigir todos os leitores históricos que compartilham precedência semelhante.

## Provas e fronteiras conferidas

| Prova | Evidência | Limite |
| --- | --- | --- |
| Head completo | Contraprova independente acrescenta entrada `cancel-checkpoint` com HMAC válido, autentica o novo journal com o verificador real e mantém o snapshot. O candidato rejeita após observar o head anterior. | Usa somente chave e banco sintéticos; não modifica autoridade externa. |
| Mesmo snapshot e commitment, versão distinta | Outra contraprova troca somente a versão durante observe; a candidata retorna503. | Não se chama esse head de válido: position/version entram no HMAC e a cadeia exige +1/+2. Produzir journal válido diferente com commitment igual exigiria colisão. O vetor válido anterior separa a comparação de head da mera validade do journal. |
| V1 admitido | Fixture independente cria checkpoint V1/anchor original e carrega o contexto real. Token positivo e ausência retornam somente boolean. Corrupção em tabela não relacionada ao lookup antes da observação falha sem observe; corrupção após observe falha na segunda auditoria. | Não simula V1 omitindo o gateway de um contexto V2. |
| Source0017 | Autor testa lookup e corrupção em `entities` inserida somente durante observe. Código chama auditoria integral na primeira e na segunda transação; a falha posterior prova a segunda. | Não há contador público de auditorias; nenhuma exceção target0018 é convertida em fallback. |
| Target0018 | Schema fixado e índices/raízes validados pelo módulo privado; alteração de schema e mudança física após observe falham503. | Seleção produtiva continua ausente. |
| Paginação real | Gateway real em fixture0018 retorna 128 linhas e depois1 para o mesmo prefixo de cancelamento; segunda página tem `complete=false`, `rangeExhausted=true`, cursor terminal null. A projeção reprova os intervalos em duas transações e coincide com a view: token invisível. Reuso da marca retorna503. | Para construir129 linhas do mesmo prefixo, somente o trigger de não repetição de auditoria é temporariamente removido na fixture e reinstalado com SQL idêntico antes de atualizar/verificar o gateway. É histórico sintético adversarial, não escrita válida de aplicação nem contexto produtivo. O pin0018 não é relaxado. |
| UNKNOWN/transport/FD6 | Autor cobre UNKNOWN remoto, revogação e exclusão com observe pendente; revisão acrescenta exceção no transporte branded e recusa da segunda chamada. | Falha de transporte fecha por invalidação; latch explícito permanece A1. |
| One-shot e efeito | `finish` remove a marca original antes de validar; `finally` fecha a prova ainda viva. FD7 candidato retorna só `{found:boolean}`; HTTP200/404/503 não expõe token/email. | Consulta pública continua GET de inspeção; não persiste descadastro. Token de entrada continua necessário no request original. |

O head completo fica vinculado pela variável local congelada e pela exclusão do contexto, enquanto a marca WeakMap vincula DB/gateway/root/anchor/request/schema/catálogo/transcrição. Essa composição é suficiente: não se exige duplicar o head dentro da marca se ela não é exposta e a comparação completa permanece obrigatória antes de consumi-la. Nenhum token de batch nem transação cruza o await; somente a prova privada de comparação atravessa, com reproof obrigatório.

`runOperationalDomainRequests` continua importando/chamando `executeOperationalPublicTokenLookup`, que usa auditoria integral. Os guardas da função candidata exigem Linux, NODE_ENV=test, POSTA_TEST_SLICE=1, ausência de Lambda e contexto fixture. `queue.report`, controle novo e cleanup não mudam.

## Execução independente e gates

Comando Linux, rede desativada:

```sh
docker run --rm --init --network none --pids-limit 64 --tmpfs /tmp:rw,nosuid,nodev \
  -e NODE_ENV=test -e POSTA_TEST_SLICE=1 \
  -v /private/tmp/posta-121-context-architect-review-20261204:/workspace:ro \
  -v /Users/pedroaugusto/Documents/Pedro/Emails/node_modules:/workspace/node_modules:ro \
  -w /workspace node:22.23.5-bookworm node --test \
  tests/architect-unsubscribe-context-review.test.mjs \
  tests/operational-unsubscribe-context-candidate.test.mjs
```

O teste de transporte foi deliberadamente ajustado para observar a segunda recusa **antes** de `context.status()`, evitando atribuir ao lookup a contenção causada pelo close adicional do status. O erro interno do status depois do fechamento pode ser de material de migração já fechado; seu texto não é o contrato público. A montagem V1 inicial continha campos extras de identidade no anchor e foi corrigida antes do resultado final; não foi falha do candidato.

Gates locais: lint PASS (seis infos preexistentes, zero erros), typecheck PASS, build PASS e `npm test` integral PASS — 2.316 testes, 2.196 PASS, 120 skips, zero falhas, 264,65s. Logs locais `/tmp/posta-121-context-architect-{lint,typecheck,build,full}.log`. A execução Linux dirigida e a suíte macOS têm finalidades distintas: a suíte macOS pula os cinco novos vetores Linux e não os substitui. `git diff --check` PASS; nenhum byte de servidor mudou em relação a fca1395.

**Resultado Linux final: 13/13 PASS, zero skips, zero falhas** (8 testes do candidato e 5 contraprovas próprias), Node22.23.5. [Log versionado](story-1-2-1-context-architecture-tests-20261204.log). Não é benchmark nem comprova AC9.

## File List desta revisão

- `tests/architect-unsubscribe-context-review.test.mjs` — cinco contraprovas independentes.
- `docs/qa/story-1-2-1-context-architecture-review-20261204.md` — este parecer.
- `docs/qa/story-1-2-1-context-architecture-tests-20261204.log` — execução Linux final.
- `docs/stories/1.2.1.story.md` — vínculo e limites; status/ACs preservados.

Nenhuma alteração em código de servidor, AWS, banco real, seleção de release, produção ou envio.
