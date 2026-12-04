# Story 1.1.2 — oráculo V07 da amostra sintética de contato e supressão

**Escopo:** fixture V0 descartável em SQLite em memória. Story `Draft`, `planSealed:false`, sem conversor, destino operacional, fonte P1 real, AWS ou envio. A [política por coluna](story-1-1-2-v0-column-contract-candidate-20261204.md) continua candidata: `contacts.status/consent` são `D` e só podem virar estado operacional após decisão por valor/época/finalidade e prova independente.

O DDL V0 não define FK de `suppressions(tenant,email)` para `contacts`, nem `CHECK` de 0/1 para `contacts.consent`. A amostra contém um contato `unsubscribed`, bit 1 e supressão com mesmo tenant/email. O [harness test-only](../../tests/helpers/legacy-v0-synthetic-harness.mjs) agora recusa, como `UNKNOWN`, bit inteiro fora de 0/1 e relação de supressão ausente ou divergente **nesta amostra**. Os motivos fixos `fixture_consent_unmapped` e `fixture_suppression_relation_unmapped` não incluem valores de linhas. Não qualificam uma supressão real sem contato como inválida; ela pode ser histórica legítima e exige política própria.

## Vetores e resultado

O teste [V07](../../tests/legacy-v0-synthetic-harness.test.mjs) mantém a fixture íntegra como `LEGACY_UNANCHORED` e confirma que mudar o bit para 0 não cria consentimento atual. Seis mutações FK-clean são recusadas: bit 2, bit −1, remoção da supressão, troca de seu tenant ou email e inclusão de uma supressão sem contato. Em cada recusa, bags tipados completos antes/depois da inspeção são idênticos; `migrationSourceEligible`, `activationPermitted`, `ack` e `send` são falsos; o motivo não divulga tenant nem email. Não há inserção, correção ou descarte no destino.

Comando: `node --test tests/legacy-v0-synthetic-harness.test.mjs tests/qa-legacy-v0-logical-links.test.mjs tests/qa-legacy-v0-storage-bag-oracles.test.mjs`, Node `v26.14.0`, **16/16 PASS**. Log final local `/private/tmp/posta-v0-v07-focused-final-20261204.log`, SHA-256 `fa8171cd910ee1da78adf0f530b3c799bf9952bbb3511f464af5ec74f3766ccf`.

No Docker Linux `node:22.23.5-bookworm`, `--network none`, o mesmo foco passou **16/16**; log `/private/tmp/posta-v0-v07-linux-final-20261204.log`, SHA-256 `04fd5987d0e855e27b7b418155761bd2b6a25938c719e453342f04c58ddfa134`.

| Gate geral no worktree final | Resultado | SHA-256 do log local |
| --- | --- | --- |
| `npm run lint` | exit 0; seis infos existentes, sem erros | `4cb556cdf8ff28fc1d0a7664b56831d919ae693977b4b8333d4b5e9520ecadaf` |
| `npm run typecheck` | exit 0 | `809ef3abe4a6d21938a073d6e19ae7a489347937b99131a3ee1ed12ce36dadb5` |
| `npm run build` | exit 0 | `a0eb0fb91ba521758a6e2271a6dc6d2b5dccca0e0879ccd93d908541ef388139` |
| `npm test` | 2.357 testes; 2.211 PASS, 146 skips, zero falhas | `dc70a613e0d4f76091cee9a4a2ea2867ed192b602cd2f55426f52afcc95311c1` |

Os logs gerais estão em `/private/tmp/posta-v0-v07-{lint,typecheck,build,npm-final}-20261204.log`. O npm completo foi repetido após acrescentar a mutação de tenant à fixture. `git diff --check` passou. Não há alteração Python; a suíte Python geral da base integrada é registrada separadamente, sem ser evidência deste recorte V07.

| Fonte | SHA-256 |
| --- | --- |
| `tests/fixtures/legacy-v0.sql` | `7e931d95f31383a300d5d4034555366e385838a56b3e2e26ac4ab028d4e7ed82` |
| `tests/helpers/legacy-v0-synthetic-harness.mjs` | `160f35e31fd754b27fa878b5a5ace52c15b0201210ef5eea004e815999ee86eb` |
| `tests/legacy-v0-synthetic-harness.test.mjs` | `3e97860d88d0f0a3212ad3af2f3d5a3862c5dece191820044dff2f9a7487bd99` |

## Limite

V07 amplia uma recusa de fixture, não fecha a política `D`/`H?`, a relação completa de todos os contatos/supressões da origem, a decisão de credenciais, mapa aprovado, plano selado ou baseline administrativo. Uma linha `subscribed`, supressão histórica sem contato ou combinação não coberta permanece `UNKNOWN` até regra versionada. O digest de catálogo observado no P1 não revela essas linhas e não torna o snapshot migrável. `migrationSourceEligible:false`, `ack:false` e `send:false` continuam para a fonte real.

### File List

- `tests/helpers/legacy-v0-synthetic-harness.mjs`
- `tests/legacy-v0-synthetic-harness.test.mjs`
- `docs/qa/story-1-1-2-v07-suppression-oracle-20261204.md`
- `docs/stories/1.1.2.story.md`
