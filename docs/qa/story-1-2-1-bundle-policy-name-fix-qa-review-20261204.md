# Story 1.2.1 — revisão QA da correção do bundle real

**Revisão:** `5a7c20ec7e7e3195d8ced556b319ca92c046757b`, base `ac03aba`, em worktree QA isolada. **Decisão:** GO para integrar o diff local; AC9 da Story mãe e produção continuam BLOCK.

## Escopo e equivalência

O único delta de produção está em `server/intake/operational-unsubscribe-readset.mjs`. A comparação tokenizada do arquivo anterior com o candidato confirma que a substituição exata das oito ocorrências do identificador local `binding` por `jobBindingRow` reproduz o novo arquivo byte a byte. Não há alteração em expressão, predicado, ordem de leitura, cardinalidade ou retorno. `scripts/package-intake-coordinator-release.py`, `FORBIDDEN_IDENTIFIERS`, `FORBIDDEN_STRING_NAMES`, loader e allowlist de builtins não mudaram no diff. O teste novo conserva o negativo `process.binding("fs")` na policy.

## Gates reproduzidos

| Verificação | Resultado |
| --- | --- |
| `python3 -B -m unittest tests.package_intake_coordinator_release_test.IntakeReleaseTest.test_actual_coordinator_entry_bundles_under_unchanged_restricted_policy tests.package_intake_coordinator_release_test.IntakeReleaseTest.test_process_binding_remains_forbidden_by_source_policy -v` | 2/2 PASS: bundle real e recusa de `process.binding`. O symlink ignorado `node_modules` apontou para as dependências já instaladas no host. |
| Docker Linux `node:22.23.5-bookworm`, `node --test --test-concurrency=2` nos cinco arquivos `operational-unsubscribe-{readset,effective-selection,page129-fd7,context-candidate}` e `operational-public-unsubscribe-read` | 27/27 PASS, zero skips. Montagem somente leitura do código e das dependências Node do host. Inclui SQL/NULL/multiplicidade, 128+1, FD7, duas fases, source0017, drift/UNKNOWN/FD6 e GET. |
| `npm run lint`; `npm run typecheck`; `npm run build` | Exit 0 nos três. Lint apresentou seis infos preexistentes, sem erro. |
| `git diff --quiet 5a7c20e^ 5a7c20e -- scripts/package-intake-coordinator-release.py` e comparação tokenizada das oito ocorrências | Exit 0 e equivalência exata. |

A primeira tentativa do teste Python não tinha `node_modules` na worktree nova e falhou antes de empacotar; após apontar para as dependências instaladas, os dois casos passaram. A primeira tentativa Docker não encontrava pacotes porque o symlink apontava para um caminho não montado no contêiner; a repetição com bind mount somente leitura passou 27/27. Essas falhas de montagem não contam como falhas funcionais. `npm test` integral será executado pelo integrador na árvore incorporada, conforme o recorte combinado; este parecer não o declara aprovado.

## Limite da decisão

GO apenas para integrar a correção local da Story 1.2.1 e executar o gate integral na árvore integrada. A Story filha permanece `Done` somente local. Este diff não demonstra origem P1 real, baseline representativa, AC9 da mãe, ingresso durável, ACK, agendamento, envio ou prontidão de produção. Nenhum acesso AWS, banco do host, push ou deploy foi feito.

### File List desta revisão QA

- `docs/qa/story-1-2-1-bundle-policy-name-fix-qa-review-20261204.md`
- `docs/stories/1.2.1.story.md` (somente seção QA Results)
