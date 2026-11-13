# QA independente — membership da Story 1.1 — 03/11/2026

**Resultado: PASS para os cenários locais de membership examinados; não é gate final da story.** A Story 1.1 permanece `InProgress`; rollback funcional e revisão integral permanecem pendentes. A revisão foi manual: CodeRabbit está desabilitado na configuração do projeto.

## Achado anterior e revalidação

O [gate anterior](story-1.1-qa-regate2-20261103.md) demonstrou que um job para contato fora do snapshot podia ser vinculado e aceito pela guarda. Na versão atual a migration materializa membros a partir da audiência elegível congelada; o vínculo exige correspondência entre membro, job, tenant, campanha, revisão e aprovação válidos. A guarda volta a verificar o membro e compara HTML renderizado, assunto, remetente e reply-to ao conteúdo congelado, além de verificar janela, status e supressão.

O teste `vínculo direto não autoriza contato excluído ou conteúdo adulterado` reproduziu as tentativas em fixture, em todas as combinações de `foreign_keys` e `recursive_triggers` ON/OFF: inserção do vínculo de contato excluído foi recusada, e jobs de membro válido com cada campo adulterado foram recusados pela guarda. Esta verificação não demonstra uma rota HTTP explorável nem protege contra administrador capaz de alterar o schema/triggers.

## Tentativas adicionais em fixture sintética

- Antes da aprovação, `UPDATE`, `DELETE` e `INSERT OR REPLACE` em membro existente foram recusados. A inserção de membro adicional foi possível, mas a aprovação subsequente foi recusada por divergência de contagem/conteúdo com o snapshot. Assim, essa tentativa falha fechada, embora possa inutilizar a revisão e exigir outra.
- Depois da aprovação, `INSERT` de membro extra, `UPDATE`, `DELETE` e `INSERT OR REPLACE` foram recusados em todas as quatro combinações de `foreign_keys` e `recursive_triggers`.
- A suíte dirigida cobriu isolamento do vínculo, invalidação após mudança e reversão de audiência, tenant anterior e novo, recusa de janela expirada, concorrência entre conexões durante claim e duas aprovações em processos independentes. O teste de duas conexões verifica o lock e a invalidação, mas não elimina a janela inevitável após a última verificação e o início de uma chamada externa.
- O teste de capacidade exercitou 15.000 guardas pontuais em aproximadamente 1,34 s na execução local, sem provedor e sem reconstruir a audiência; é microbenchmark, não campanha E2E nem throughput real.

## Comandos executados

`node --test tests/campaign-approval-queue.test.mjs tests/campaign-approvals.test.mjs tests/campaign-approval-performance.test.mjs tests/migration-approval-schema-safety.test.mjs tests/campaign-approval-rollback-concurrency.test.mjs`: **24/24 PASS**, zero skips. As tentativas adicionais foram executadas em `:memory:` com dados `example.invalid`. Nenhum provedor real foi chamado. Não executei suíte completa, build ou gate QA formal nesta revisão.

## SHA-256 dos bytes revisados

| Arquivo | SHA-256 |
| --- | --- |
| `server/migrations/0002-campaign-approval.mjs` | `994e0af0a624eee20b6c403b7e50c5952a22b26fc0513a514ee754f129da2c67` |
| `server/campaign-approvals.mjs` | `f630687d6dd4cb9602f05aca1f171d1b517b9c1a65b1d3cf324e40d9fe41534d` |
| `server/app.mjs` | `81eda97a20196aea290697aa7656d774d38af861e0c816afee4bea6fd359bcfd` |
| `tests/campaign-approval-queue.test.mjs` | `016536847b4a798e4107be8c8e1df2948b88a2192e2b893041165d1ea42b9ecc` |
| `tests/campaign-approvals.test.mjs` | `06b0709ece3e31066e94b90f91189d0c8212acc97936c6c31a259c5ad9d15849` |
| `tests/campaign-approval-performance.test.mjs` | `c2733d2f15c474663076a7b94be3167cbaff707451554d4efd1d672e83a0bf22` |
| `tests/migration-approval-schema-safety.test.mjs` | `4515b775d2f74be62873195e9069517c2efb0fea7b66ba115d48874c0b6fb5e3` |
| `tests/campaign-approval-rollback-concurrency.test.mjs` | `271feea2a7dab34ce2f59b2fd25e5f06244f3656d0df04b7190121c36ed6557b` |

Não alterei código, story, ambiente, base operacional ou gates de envio. Alterações posteriores invalidam esta evidência para os arquivos afetados.
