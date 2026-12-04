# Story 1.2.1 — seleção explícita da fixture FD7

Data: 04/12/2026. Base: `6df6eb0`. Escopo: uma ligação candidata entre o loop real de requests FD7 e `executeOperationalPublicTokenLookupCandidateFixture`, sem seleção operacional.

## Mudança

`runOperationalDomainRequests` continua passando o handler histórico de auditoria integral. A função nova `runOperationalDomainRequestsCandidateFixture` passa o handler de readset apenas com Linux, `NODE_ENV=test`, `POSTA_TEST_SLICE=1` e sem Lambda; o próprio handler ainda exige contexto com `config.fixture`. O dispatcher preserva serialização, supervisor FD6, `domainBusy`, fechamento de canal e a resposta pública `{found:boolean}`. Nenhum request FD7 escolhe o handler.

## Prova dirigida

Comando em contêiner Linux Node 22.23.5, sem rede, com a árvore e `node_modules` montados somente para leitura:

```sh
node --test tests/operational-unsubscribe-context-candidate.test.mjs tests/operational-public-unsubscribe-read.test.mjs
```

**11/11 PASS, zero falhas/skips.** O teste alterado entra por `runOperationalDomainRequestsCandidateFixture` e `runOperationalDomainRequestLoop` real, via HTTP/FD7, em vez de montar manualmente um callback direto. Confere 200 para token existente, 404 para ausente, 503 após revogar a sessão, e ausência de token/email no corpo. Os testes dirigidos restantes verificam fase dupla com `observeHead`, recuperação em UNKNOWN/throw, reproof após mudança física, source0017 e schema target0018 divergente. A rota normal, exercitada no teste público, mantém seu comportamento e não ganha essa seleção.

Gates da worktree: `npm run lint` PASS (seis infos preexistentes, zero erros); `npm run typecheck` PASS; `npm test` PASS (2.320 testes, 2.199 PASS, 121 skips, zero falhas, duração 293.837s; log `/tmp/posta-121-selection-npm-test-20261204.log`); `npm run build` PASS. O host macOS pula os casos Linux, razão para a execução dirigida no contêiner. `git diff --check` PASS.

## Limite

Esta prova usa banco, autoridade e sessão sintéticos em Linux. Não mede AC9 nem demonstra a seleção da release, dados de origem ou implantação. A função operacional continua ligada ao handler integral; AC3/AC5 exigem patch próprio de substituição, oráculos da seleção efetiva, revisão @data-engineer/@architect/@qa e gates convergidos. Story 1.2 permanece `Draft`. Não há ingresso durável, ACK, grant, envio ou AWS nesta mudança.

File List: `server/intake/operational-domain-coordinator.mjs`, `tests/operational-unsubscribe-context-candidate.test.mjs`, `docs/stories/1.2.1.story.md`, este relatório.
