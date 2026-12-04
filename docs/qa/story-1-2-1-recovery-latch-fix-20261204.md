# Story 1.2.1 — correção do latch na observação candidata

Data: 04/12/2026. Base do patch: `fca1395`. Finding A1 congelado por @architect em `d246f63`: no transporte quebrado, o cliente branded invalida bindings e o `fence()` pós-`observeHead` lançava antes de `state.recoveryRequired=true`. As respostas já falhavam 503, mas o latch mutável não estava provado. Esta alteração corrige somente a composição candidata de fixture; a rota produtiva ainda usa auditoria integral.

## Correção e oráculo

- O await de `observeHead` tem catch específico que marca `recoveryRequired=true` antes de falhar. Resposta ausente, UNKNOWN, transporte diferente de `RESPONSE_RECEIVED` ou estado não `CONFIRMED` marca o latch **antes** do fence pós-await. O fence continua obrigatório antes de qualquer segunda transação/uso de resposta confirmada. Prova WeakMap, rollback, fechamento e normalização 503 permanecem.
- `inspectOperationalPublicTokenLookupRecoveryLatchFixture` expõe apenas um boolean do estado mutável e somente em Linux, `NODE_ENV=test`, `POSTA_TEST_SLICE=1`, contexto fixture e sem Lambda. Não chama `context.status()` nem fornece DB, gateway, client ou material sensível. Um teste força erro no transporte branded, vê 503 e latch=true **antes** da segunda tentativa, que é recusada sem outra observação. O teste UNKNOWN também verifica latch=true.
- `executeOperationalPublicTokenLookup` e `runOperationalDomainRequests` não chamam a composição candidata. Nenhum fastpath foi selecionado; não há ingresso, grant, ACK ou envio.

## Ensaios dirigidos

Comando para o candidato em Linux/Node22.23.5, rede desligada: `docker run --rm --network none --pids-limit 64 --tmpfs /tmp:rw,nosuid,nodev -e NODE_ENV=test -e POSTA_TEST_SLICE=1 -v /private/tmp/posta-121-unsubscribe-context-20261204:/workspace:ro -v /Users/pedroaugusto/Documents/Pedro/Emails/node_modules:/workspace/node_modules:ro -w /workspace node:22.23.5-bookworm node --test tests/operational-unsubscribe-context-candidate.test.mjs`. Resultado: **9/9 PASS**, sem skips.

As cinco contraprovas independentes de @architect em `d246f63` foram copiadas temporariamente com `git show d246f63:tests/architect-unsubscribe-context-review.test.mjs > tests/architect-unsubscribe-context-review.test.mjs`, executadas contra o patch e removidas sem integrar o parecer de outro agente. Comando: mesma imagem/montagens, com `--init` e `node --test tests/architect-unsubscribe-context-review.test.mjs tests/operational-unsubscribe-context-candidate.test.mjs`. Resultado: **14/14 PASS**, sem skips: V1 admitido com duas auditorias, journal autenticado posterior com snapshot igual, versão inválida com snapshot/commitment iguais, transporte branded e página real 128+1 do gateway. A contraprova de transporte antiga só demonstrava 503 e bindings invalidados; o novo teste do autor demonstra separadamente o latch mutável. O commit `d246f63` permanece artefato de revisão independente, fora deste patch.

Regressão Linux do GET público original e de `queue.result`: `node --test tests/operational-public-unsubscribe-read.test.mjs tests/queue-result-operational-0018.test.mjs` passou **7/7**, sem skips, no mesmo container. O handler público permanece integral.

Esses testes não selecionam o fastpath em `runOperationalDomainRequests`, não substituem uma revisão independente deste patch e não aceitam AC3/AC5 ou AC9. A publicação de uma rota candidata exigirá mudança separada e novos gates. Sem AWS ou banco real.

## Gates

| Comando | Resultado | Limite |
| --- | --- | --- |
| `npm run lint` | PASS, seis infos preexistentes, zero erros | análise estática |
| `npm run typecheck` | PASS | configuração TypeScript |
| `npm test` | PASS; 2.312 testes, 2.196 PASS, 116 skips, zero falhas | suíte macOS pula os vetores Linux |
| `npm run build` | PASS | build local |
| `git diff --check` | PASS | formatação do diff |

Nenhum arquivo Python foi alterado. Não houve AWS, ingresso, ACK, grant, envio ou push.
