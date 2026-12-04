# Story 1.2.1 — QA independente do patch A1 `445dfa2`

Data: 04/12/2026. Base `fca1395`; escopo limitado à composição candidata de fixture, ao latch de recuperação e às regressões locais. Nenhum acesso AWS, banco real, ingresso, ACK, grant ou envio.

## Vereditos

| Decisão | QA | Razão |
| --- | --- | --- |
| Integrar o patch A1 e seus testes como **fixture Linux não selecionada** | **GO/PASS** | O `catch` de `observeHead` marca `state.recoveryRequired=true` antes de lançar 503. Resposta ausente/UNKNOWN/não confirmada também marca antes do fence posterior. O fence continua antes de abrir a segunda transação. A prova privada é fechada em `finally`; o retorno e os erros não adicionam token/PII. |
| Selecionar o fastpath público, substituir a auditoria integral ou aceitar AC3/AC5/AC9 | **BLOCK** | `runOperationalDomainRequests`/ingress continuam chamando `executeOperationalPublicTokenLookup`, a auditoria integral. O patch não modifica seleção nem demonstra o comportamento da rota selecionada. É necessário revisar o diff futuro de seleção, rodar os vetores nele e fechar gates convergidos. A Story 1.2 permanece `Draft`, AC9 aberto e dependente de baseline e demais readsets. |

## Ordem e fechamento observados

O diff `fca1395..445dfa2` altera somente o await de autoridade e acrescenta observador booleano de fixture. Em throw do cliente branded, o `catch` fixa `recoveryRequired` antes que `state.check()` no fence pós-await possa rejeitar o cliente envenenado. Em UNKNOWN ou resposta ausente, `confirmed=false` fixa o latch antes do mesmo fence. Em resposta confirmada, o fence continua obrigatório **antes** de `state.db.exec('BEGIN')` da segunda fase. Uma exceção de fence não vira `found:false`; o `catch` externo normaliza 503. A segunda chamada é recusada sem nova observação.

O observador `inspectOperationalPublicTokenLookupRecoveryLatchFixture` retorna só boolean; exige Linux, `NODE_ENV=test`, `POSTA_TEST_SLICE=1`, contexto com marca fixture e ausência de Lambda. Os testes leem o latch **antes** da segunda chamada e não dependem de `context.status()`, que expõe o estado inicial do loader e pode fechar um contexto inválido. A prova de segundo lookup 503 e contador de `observeHead` sem incremento separa latch de mero fechamento por status.

## Testes e limites

QA executou em Docker Linux/Node 22.23.5, rede desligada e dependências locais montadas:

```sh
node --test \
  tests/architect-unsubscribe-context-review.test.mjs \
  tests/operational-unsubscribe-context-candidate.test.mjs \
  tests/operational-public-unsubscribe-read.test.mjs \
  tests/queue-result-operational-0018.test.mjs
```

**21/21 PASS, zero skips/falhas**: 5 contraprovas independentes congeladas em `d246f63`, 9 testes do candidato corrigido, 2 do GET público original e 5 de `queue.result`. QA copiou temporariamente o teste de arquitetura para a worktree por `git show`, executou e removeu o arquivo antes do commit; este parecer não incorpora mudanças de outro revisor.

| Vetor | Prova reproduzida | Limite |
| --- | --- | --- |
| A1 throw/UNKNOWN | 503, latch mutável `true` antes da segunda chamada, cliente poisoned/segunda recusa e nenhum `observeHead` adicional. | Guardado em fixture; produção ainda usa handler integral. |
| Head completo | Journal posterior autenticado, com snapshot igual e position/version/commitment diferentes, é rejeitado. Alteração inválida apenas de versão também é rejeitada. | Dados e autoridade sintéticos, sem banco real. |
| Duas fases/FD6 | V1 admitido audita antes/depois; source0017 audita depois de observação; revogação FD6 e `domainBusy` pendente falham fechados. | O caminho selecionado ainda deverá repetir essas provas. |
| Paginação e prova | Gateway real devolve 128+1 cancelamentos autenticados, reprova a view e consome a marca uma vez. | O histórico 129 é adversarial sintético com trigger restaurado antes da validação; a paginação é ensaio do gateway/readset, não do contexto FD7 com 129 cancelamentos. |
| Saída | Fixture FD7/HTTP preserva 200/404/503 sem token/email no corpo e retorno `{found:boolean}`. | O token de entrada continua no request existente; esta revisão não audita todos os logs. |

`git diff fca1395..445dfa2 --check` passou. O relatório do autor registra `npm run lint`, `npm run typecheck`, `npm test` (**2.312 testes, 2.196 PASS, 116 skips, zero falhas**) e `npm run build` como PASS no host. QA não repetiu a suíte integral: a alteração é focal, a suíte host já foi executada sobre este commit e os vetores de segurança relevantes foram reproduzidos em Linux. Nenhum teste dirigido foi pulado.

File List QA: este parecer e a seção `QA Results` de `docs/stories/1.2.1.story.md`. Nenhum arquivo de servidor/teste foi alterado nesta revisão QA.
