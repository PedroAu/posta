# Story 1.2.1 — QA independente do seletor FD7 de fixture `b6629a6`

Data: 04/12/2026. Base revisada `6df6eb0`; commit `b6629a6`. Escopo: `runOperationalDomainRequestsCandidateFixture`, refatoração interna `runRequests`, teste FD7/HTTP e preservação do entrypoint `runOperationalDomainRequests`. Sem AWS, banco real, ingresso, ACK, grant ou envio.

## Vereditos separados

| Decisão | QA | Alcance |
| --- | --- | --- |
| Integrar seletor e testes como **fixture Linux explícita, não operacional** | **GO/PASS** | `runOperationalDomainRequests` passa explicitamente `executeOperationalPublicTokenLookup` integral; o seletor candidato passa `executeOperationalPublicTokenLookupCandidateFixture` somente pelo entrypoint de teste guardado. O request FD7 não escolhe a função. Serialização e loop automático permanecem comuns. |
| Selecionar fastpath operacional, substituir auditoria integral ou aceitar AC3/AC5/AC9 | **BLOCK** | O entrypoint operacional ainda usa a auditoria integral. Falta um diff de seleção operacional própria, testes pelo caminho efetivo, revisão convergida e gates nesse diff. AC9 da Story 1.2 exige baseline de responsividade e demais readsets; a mãe permanece `Draft`. |

## Contraprovas QA

QA acrescentou `tests/qa-unsubscribe-fd7-selector-review.test.mjs`, com três testes que não constavam do patch do autor:

1. O seletor de fixture rejeita **sincronamente** `NODE_ENV=production`, ausência de `POSTA_TEST_SLICE=1` e ambiente Lambda antes de abrir o loop.
2. Um clone do contexto, enviado pelo loop FD7 real ao seletor de fixture, recebe 503 genérico sem nova observação de autoridade. O guard do seletor é de ambiente; a marca privada do contexto é exigida no handler candidato. Este vetor prova a recusa do lookup, não uma propriedade geral do loop automático com contexto inválido.
3. Após criar a fixture, o canal e o servidor, QA desativou `POSTA_TEST_SLICE` antes do GET: o **entrypoint operacional** retornou HTTP 200 com a auditoria integral; a chamada direta ao candidato recusou 503. Isto separa os dois handlers em execução, além da inspeção estática do código. Uma tentativa preliminar de usar índice extra como discriminador foi descartada porque a auditoria integral também recusou o schema adulterado; não é evidência de seleção acidental.

O teste do autor agora passa pela função `runOperationalDomainRequestsCandidateFixture` e pelo loop FD7 verdadeiro até HTTP: token visível 200, ausente 404, sessão revogada 503, sem token/email nos corpos. O token permanece no request de inspeção já existente; a prova não audita todos os logs. O seletor não grava intenção de descadastro nem concede ACK ou envio.

## Execução e limites

Em Docker Linux/Node 22.23.5, sem rede, com `NODE_ENV=test`, `POSTA_TEST_SLICE=1` e dependências locais montadas, QA executou:

```sh
node --test \
  tests/qa-unsubscribe-fd7-selector-review.test.mjs \
  tests/architect-unsubscribe-latch-review.test.mjs \
  tests/operational-unsubscribe-context-candidate.test.mjs \
  tests/operational-public-unsubscribe-read.test.mjs \
  tests/queue-result-operational-0018.test.mjs
```

**22/22 PASS, zero falhas/skips**: 3 contraprovas QA do seletor, 3 contraprovas A1 congeladas por @architect em `2cdc845`, 9 do candidato, 2 do GET público integral e 5 de `queue.result`. O teste de arquitetura foi copiado temporariamente por `git show` para reprodução e removido antes do commit QA. Log local: `/tmp/posta-121-fd7-selection-qa-tests-20261204.log`. Os vetores anteriores de journal autenticado com snapshot igual, V1 e paginação real permanecem nas revisões de contexto/A1; `b6629a6` não altera esse código.

QA também reproduziu **4/4 PASS** da revisão arquitetural FD7 congelada em `f04a4b3`, separadamente, na mesma worktree. Ela distingue readset e auditoria integral por corrupção física fora do readset, confirma que um quinto argumento de handler no entrypoint operacional é ignorado, que 400 não quebra a próxima sequência, e que sequência inicial forjada fecha o canal antes do dispatch. Esse arquivo também foi copiado só para execução e removido.

`git diff 6df6eb0..b6629a6 --check` passou. QA repetiu `npm run lint` no host: PASS, seis infos preexistentes, zero erros; `npm run typecheck` em Docker: PASS. A tentativa de lint dentro do Docker falhou apenas porque o `node_modules` montado contém o binário Biome para macOS, não o pacote `@biomejs/cli-linux-arm64`; a execução no host com a mesma árvore passou. O relatório do autor registra `npm test` PASS (**2.320 testes, 2.199 PASS, 121 skips, zero falhas**) e `npm run build` PASS no host. QA não repetiu a suíte integral, pois o código novo é o seletor de fixture e as regressões relevantes foram executadas em Linux; os testes macOS pulam essa fixture.

File List QA: `tests/qa-unsubscribe-fd7-selector-review.test.mjs`, este relatório e as entradas de QA na Story 1.2.1. Nenhum arquivo de servidor foi alterado por QA.
