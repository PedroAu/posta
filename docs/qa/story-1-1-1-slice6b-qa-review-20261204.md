# Story 1.1.1 — parecer QA independente do recorte 6b

**Candidato:** `86f52c8284633a3df702b5a7f16ca8d8e4472a56`, base `1077f62`. **Decisão:** GO/PASS somente para integração local da fixture sintética. Story 1.1.1 permanece `InProgress`; aceite integral AC3/6, mãe 1.1 e produção ficam BLOCK.

## Contrato observado

O diff altera apenas o driver e o teste de composição em `tests/`, mais relatório e Story. O driver permite `Date.now` deslocado em exatamente 120.000 ms somente com `NODE_ENV=test`, `POSTA_TEST_SLICE=1` e ausência da variável Lambda. O relógio monotônico usado para deadline do lock não foi substituído; não há relógio injetável na API da composição. A autorização do avanço original é criada no pai com `expiresAt = agora + 60.000 ms`, antes do novo processo. O `SIGKILL` ocorre na fronteira `after-reserve`, depois de `mutateHeld(..., "reserve", ...)`; o recuperador chama `reconcile(attemptId)`, cujo caminho chama `complete(attemptId)` sem nova reserva ou autorização.

O teste novo verifica `SIGKILL`, zero efeito de origem e um comando witness antes da recuperação; depois verifica `COMMITTED`, revisão 4, um RESULT do mesmo attemptId, fence `recovery` ligado ao scope morto, um efeito de origem, dois comandos witness (bootstrap + avanço) e `EXACT_REPLAY` sem novos efeitos. Os oito gates de capability permanecem falsos. O teste novo não inspeciona explicitamente a fase `PENDING_ADVANCE` antes da recuperação, mas a fronteira de fault está após reserva persistida e os testes dirigidos preexistentes inspecionam essa fase; isso não bloqueia o recorte local.

## Execução independente

| Gate | Resultado |
| --- | --- |
| `node --test tests/qa-continuity-slice6b-clock-guard.test.mjs` | 1/1 PASS, com cinco negativos: produção, slice não teste, Lambda, offset diferente e offset inválido. Todos recusados antes de abrir a composição. |
| `node --test tests/spool-key-continuity-composition.test.mjs tests/spool-key-continuity-recovery.test.mjs tests/operational-spool-key-continuity.test.mjs tests/cooperative-global-lock.test.mjs tests/experimental-local-serial-arbiter.test.mjs` | 58/58 PASS, zero skips, incluindo o caso novo e as regressões de crash, replay, lock e fence. Node v26.14.0. |
| `npm run lint`; `npm run typecheck` | Exit 0. Lint reportou seis infos preexistentes, sem erros. |
| Hashes dos dois executáveis e dos logs do autor, mais rodapé de `npm test` | Conferem com o relatório do recorte: `npm test` 2.352 testes, 2.206 PASS, 146 skips, zero falhas. A suíte integral não foi repetida por QA. |
| `git diff --check` | Exit 0 na revisão. |

SHA-256 conferidos: driver `1204dfd0e5366f61be3d91364003df21f32f6234bc3e319bd61fdc35f9003f10`; teste de composição `c9854bf1df5f8ab61a07ba69aeed03369a6e475cb55cb3be6320caadc4e435e4`; log integral do autor `6994fcc6ad4a031aa4e8a8a7215efb6d17203bb7f363fb3e043de34b4cd54880`.

## Limite

O deslocamento de relógio é um recurso da fixture em processo novo e não mede a disponibilidade temporal da autoridade externa. A unicidade observada é para este interleaving local com lock cooperativo; não demonstra exclusão de escritores externos, chamada Workerd em voo, power loss, custódia independente, restore conjunto ou integração operacional. O cenário não abre grant, ACK, agendamento ou envio.

### File List desta revisão QA

- `tests/qa-continuity-slice6b-clock-guard.test.mjs`
- `docs/qa/story-1-1-1-slice6b-qa-review-20261204.md`
- `docs/stories/1.1.1.story.md` (somente QA Results)
