# Story 1.1.2 — revisão QA independente do oráculo V11 de vínculos

**Candidato:** `5c6ad4292279329d6a290426c499acc357119ca9`, base `6cd1c29`, em worktree QA isolada. **Decisão:** GO/PASS somente para integrar o oráculo e os testes sintéticos locais. A Story permanece `Draft`; plano selado, P1 real elegível, AC1–6 completos e produção continuam BLOCK.

## Revisão do contrato

O DDL V0 da fixture declara `jobs.tenant`, `jobs.campaign`, `jobs.contact` e `jobs.email` como `NOT NULL`, mas não cria FKs para essas relações. `contacts.tenant` e `entities.tenant` têm FKs para `tenants`, sem exigir que coincidam com `jobs.tenant`. A nova consulta test-only usa `LEFT JOIN` pelas identidades de contato/campanha, recusa ausência de qualquer lado e compara os dois tenants e o email do job com o contato via `IS NOT`. O `NOT NULL` do catálogo, já verificado pelo harness, impede que dois valores `NULL` passem como igualdade. A consulta só retorna `COUNT(*)`; o relatório público acrescenta apenas o código fixo `logical_link_mismatch`.

As quatro mutações do autor — contato ausente, campanha ausente, job com tenant de outro registro e email divergente — passam em `PRAGMA foreign_key_check`, mas ficam `UNKNOWN`, com `migrationSourceEligible`, `ack` e `send` falsos. O teste mede bags tipados antes/depois da inspeção, de modo que a mutação deliberada não seja confundida com escrita do oráculo. A fixture intacta continua `LEGACY_UNANCHORED` por `operational_policy_pending`.

## Contraprovas e gates

| Verificação | Resultado |
| --- | --- |
| `node --test tests/legacy-v0-synthetic-harness.test.mjs tests/qa-legacy-v0-logical-links.test.mjs` em Node 26.14.0 local | 14/14 PASS, zero skips. |
| Mesmo comando em Docker Linux `node:22.23.5-bookworm`, sem rede e com código somente leitura | 14/14 PASS, zero skips. |
| Teste QA adicional | Quatro mutações FK-clean no lado de `contacts.tenant`, `entities.tenant`, `jobs.tenant` órfão e `contacts.email`: todas retornam somente `logical_link_mismatch`, `UNKNOWN`, quatro gates falsos e bags idênticos antes/depois. O JSON da resposta não contém email, tenant, id de job/campanha nem o valor privado injetado. A fixture íntegra e o manifesto mantêm `planSealed:false` e gates falsos. |
| `npm run lint`, `npm run typecheck`, `npm run build`; `git diff --check` | Exit 0. Lint tem seis infos preexistentes, sem erro. |

A primeira tentativa de lint/typecheck nesta worktree retornou código 127 por ausência do symlink local ignorado `node_modules`; após apontar para as dependências já instaladas, lint, typecheck e build passaram. O autor relatou `npm test` com 2.208 PASS, 146 skips e zero falhas, mas QA não repetiu nem conferiu log hash desse gate; a integração deve executar a suíte integral sobre a árvore incorporada.

## Limite da decisão

O oráculo cobre somente os vínculos da amostra `jobs` e não declara política para outros dados históricos, `provider_events`/`provider_id`, supressões, estados desconhecidos ou a equivalência V0→0018. A fonte P1 real não foi aberta nem qualificada. O manifesto continua `planSealed:false`, sem conversor, baseline autenticado, seleção, ACK, agendamento ou envio. O checklist AC6 geral e a decisão para `Ready` seguem abertos.

### File List desta revisão QA

- `tests/qa-legacy-v0-logical-links.test.mjs`
- `docs/qa/story-1-1-2-v0-logical-links-qa-review-20261204.md`
- `docs/stories/1.1.2.story.md` (QA Results e File List)
