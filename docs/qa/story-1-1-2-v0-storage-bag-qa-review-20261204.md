# Story 1.1.2 — revisão QA dos oráculos V01/V18

**Checkpoint revisado:** `1f26642`, integrado localmente como `844da19`; [Story 1.1.2](../stories/1.1.2.story.md) permanece `Draft`. Revisão em worktree isolada em 04/12/2026. Escopo: apenas [duas contraprovas sintéticas](story-1-1-2-v0-storage-bag-oracles-20261204.md), sem conversor ou acesso a P1/AWS.

## Veredito

**GO/PASS para integrar os testes e esta revisão como evidência local parcial de V01/V18.** A fixture atual classifica `LEGACY_UNANCHORED` com elegibilidade, ACK e envio falsos. Os três valores inválidos testados pelo autor (`contacts.consent` em texto, `users.name` e `jobs.error` em BLOB) retornam `UNKNOWN` e `storage_class_mismatch`; o `NULL` permitido em `jobs.error` preserva a classe histórica. Os bags de contatos adicionais são invariantes à ordem de inserção e mudam quando os bytes do nome mudam, sem publicar nomes ou emails.

**BLOCK para `Ready`, conversor, AC1–6 completos, migração de P1, seleção de geração, ACK e envio.** O teste usa `DatabaseSync(':memory:')` e fixture versionada; o classificador não decide os 20 campos `D`, três `H?`, credenciais legadas, `meta` por valor, política de retry, destino ou baseline sem predecessor. Match do catálogo P1 não autentica linhas, época ou autoridade. O resultado local não demonstra comportamento do host nem plano selado.

## Contraprova independente

Acrescentei [teste QA](../../tests/qa-legacy-v0-storage-bag-oracles.test.mjs) para a coluna nullable `jobs.error`: `NULL`, texto vazio e BLOB vazio mantêm a mesma contagem; texto e BLOB vazios têm `hex(CAST(... AS BLOB))=''`, mas tipos SQLite diferentes. Os três bags geram digests distintos. O texto vazio ainda classifica `LEGACY_UNANCHORED`, enquanto BLOB vazio classifica `UNKNOWN` com `storage_class_mismatch`, elegibilidade/ACK/envio falsos e relatório sem ID da linha. Esse caso confirma que o bag não confunde classe com bytes e que a recusa não depende de bytes BLOB não vazios.

Reproduzi os hashes SHA-256 declarados pelo autor para a fixture, CSV de 53 colunas, inventário 0018 e teste original: `7e931d95…`, `c2aafce6…`, `4b5ad23f…`, `f4378280…`. A inspeção do diff confirma que o recorte adiciona só testes e documentação da Story; nenhuma rota, migration ou política de produção foi alterada.

## Gates

| Comando | Resultado |
| --- | --- |
| `node --test tests/legacy-v0-synthetic-harness.test.mjs tests/qa-legacy-v0-storage-bag-oracles.test.mjs` | 10/10 PASS; zero skips/falhas; Node 26.14.0 |
| Os mesmos dois testes em `node:22.23.5-bookworm`, Docker `--network none`, worktree read-only | 10/10 PASS; zero skips/falhas |
| `npm run lint` | Exit 0; seis infos, zero erros |
| `npm run typecheck` | Exit 0 |
| `npm run build` | Exit 0 |
| `npm test` | Exit 0; 2.326 testes, 2.202 PASS, 124 skips, zero falhas |
| `git diff --check` | Exit 0 |

Logs locais SHA-256: lint `f57c5470d251bd3ecfda9571b5f433108ec4d2102ab7284339644abb57ba61fa`, typecheck `809ef3abe4a6d21938a073d6e19ae7a489347937b99131a3ee1ed12ce36dadb5`, build `8ab25a3d2b3652400fe00b4b7ac727e73a192ca09c05e06c597e94de38898f96`, `npm test` `b6742a07fa8e8b8bec6ad5df7078aaa497d4f8bd95b16113e0f6f0d267268a92`. O log completo inclui a contraprova QA. `node_modules` nesta worktree é link local para as dependências já instaladas no checkout principal e não faz parte do commit. A execução completa não altera o veredito operacional.

## File List da revisão

- `tests/qa-legacy-v0-storage-bag-oracles.test.mjs`
- `docs/qa/story-1-1-2-v0-storage-bag-qa-review-20261204.md`
- `docs/stories/1.1.2.story.md` (QA Results e vínculo na File List)
