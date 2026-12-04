# Integração local — vínculos V0 e população V5 pré-fork

**Data:** 04/12/2026. **Branch:** `codex/posta-final-local-integration-20261203`. **Head dos gates:** `c47976b`. Os commits locais `4313e8d`/`f36cef2` (Story 1.1.2, data engineering/QA) e `6f182df`/`c47976b` (Story 0.2.1, desenvolvimento/QA) foram incorporados sem conflito sobre `6cd1c29`. Nenhum push, AWS, deploy, P1 real, banco real ou envio ocorreu.

O [oráculo V0 V11](story-1-1-2-v0-logical-links-oracle-20261204.md) recusa, em fixture sintética, jobs com contato/campanha ausentes, tenant ou email divergentes, vínculos não declarados como FK no DDL antigo; [QA](story-1-1-2-v0-logical-links-qa-review-20261204.md) deu GO somente para integração local. O [produtor V5 pré-fork](story-0-2-1-v5-launcher-population-slice-20261204.md) exige uma população singleton da unit por `systemctl`, `/proc` e `cgroup.procs` com leituras repetidas; [QA](story-0-2-1-v5-launcher-population-qa-review-20261204.md) deu GO apenas a esse produtor não selecionado.

| Gate na integração | Resultado | SHA-256 do log local |
| --- | --- | --- |
| Fixture systemd privada V5 | Singleton sintético aceito, sete condições de recusa/isolamento verdadeiras, `runtimeSelected:false` | `da6dd6ae6f9aebd7afb6540a6c03c182920d1f99713a9aefca6dbb9f1475a47c` |
| Python Linux focal V5 com fixture ativada | 24/24 PASS | `f9246fdef90eef0ec36d8bc63cdcbb474d5886bb3a7f6a406394a0e941206c08` |
| Node focal V0, autor + QA | 14/14 PASS | `2473d78c4dc14c4183c2f627911a5e9789dd742b1effd662378ec255b665fe10` |
| `npm run lint` | PASS | `e27f5cd482857097c37c4887fce2df638d8ca0b728513e766460e9a28c09cca9` |
| `npm run typecheck` | PASS | `809ef3abe4a6d21938a073d6e19ae7a489347937b99131a3ee1ed12ce36dadb5` |
| `npm run build` | PASS | `3780bd2fc09fb82682c003cfbd4972c64e6a89d84db4b1a180b61b3b02731c02` |
| `npm run test:python` no macOS | 894 testes; 754 PASS, 140 skips, zero falhas | `e225140a610719bce0262f8754b1dc96b11a56787684b616bfb817ee564c3674` |
| `npm test` | 2.356 testes; 2.210 PASS, 146 skips, zero falhas | `188f6828fdd5ee806780e3eae1456a9965c28a39b89427c99436b86ed9028e0e` |

Logs locais descartáveis em `/tmp/`, todos com prefixo `posta-final-v5-population-`: `systemd-20261204.log`, `python-focused-full-20261204.log`, `v0-focused-20261204.log`, `lint-20261204.log`, `typecheck-20261204.log`, `build-20261204.log`, `python-20261204.log` e `npm-20261204.log`. `git diff --check` passou; worktree limpa antes deste relatório.

## Limite de decisão

O positivo systemd executa `/bin/sleep`, com InvocationID/FragmentPath obtidos da própria unit de teste. A comparação local não autentica Python launcher, source FD, bytes de release nem pins independentes. Falta ligar o produtor ao `_owner()` com `ReleaseVerifier.verify_starting_process` no mesmo escopo; faltam quatro helpers, manifest/policy V5, verificador pós-fork e inventário FD por fase revisado. `mode(runtime)` positivo, seleção V5 e AC1–6 seguem bloqueados. A Story 1.1.2 continua `Draft`, `planSealed:false` e P1 inelegível; vínculos de uma fixture não são conversão V0→0018 nem política de credenciais. Ingresso 2xx, ACK, `DeleteMessage`, agendamento produtivo e envio real permanecem fechados.

### File List

- `docs/qa/local-integration-v0-links-v5-population-20261204.md`
- `docs/stories/0.2.1.story.md`
- `docs/stories/1.1.2.story.md`
