# Story 1.1.2 — harness sintético inicial V0→0018

**Estado:** laboratório de teste somente; Story 1.1.2 permanece `Draft`/NO-GO. Base `82f5e4c`. Nenhuma fonte real, staging P1, AWS, seleção MAIN, conversão ou envio é acessada. O harness usa apenas [`legacy-v0.sql`](../../tests/fixtures/legacy-v0.sql), o [inventário estático](story-1-1-2-v0-0018-inventory-20261204.json), o [CSV de 53 colunas](story-1-1-2-v0-column-map-candidate-20261204.csv) e cópias SQLite em memória.

## O que o laboratório verifica

| Vetor da matriz | Oráculo executado | Limite |
| --- | --- | --- |
| V01 | SHA da fixture, catálogo com objetos/SQL exatos, `table_xinfo`, integridade, FK, tipos efetivos e cobertura 53/53; objeto, coluna, declaração ou head/ledger extra recusados. | Classificação de **fixture** `LEGACY_UNANCHORED`, não classificador da origem real. Não mede identidade física/WAL/SHM. |
| V02 parcial | Endereços das 53 colunas presentes no inventário 0018 e SHA dos 18 arquivos de migration iguais ao inventário. | Não existe plano V0 compilado/selado, readset ou conversor. |
| V03/V05 parcial | Sessão sintética com expiração futura e `meta.signing_key` falsa continuam na fonte histórica; relatório não divulga valores e todos os gates operacionais ficam falsos. | Sem destino, cold load ou teste de autenticação; política do proprietário pendente. |
| V11 parcial | FK órfã inserida com FK desligada é detectada por `foreign_key_check`; linha permanece na fixture. | Não cobre todas as relações cruzadas/tenants sem FK. |
| V18 parcial | Auditor calcula bags de linhas completas por tabela com `typeof` e bytes hex, ordena sem depender da ordem de leitura e detecta mudança de coluna. | Não compara destino porque não há transformação aprovada. |
| V19 parcial | O relatório expõe apenas códigos de recusa e flags fechados, sem valores de email, token ou chave. | Não é auditoria de logs de conversor ou crash. |

Todas as variantes retornam `migrationSourceEligible:false`, `activationPermitted:false`, `ack:false` e `send:false`. Mesmo a fixture exata só recebe classe histórica; a política dos grupos `D`/`H?` está pendente. O harness não grava tabela operacional, não inicializa `meta.signing_key`, não cria head, predecessor, source manifest V1, journal, assinatura ou baseline.

V04, V06–V10, V12–V17 e o restante de V01/V02/V03/V05/V11/V18/V19 permanecem **sem execução**. Dependem das decisões e interfaces listadas na [matriz QA](story-1-1-2-v0-adversarial-matrix-candidate-20261204.md), inclusive credenciais, estados operacionais, plano selado, CAS, autoridade/testemunho simulados e publicação. O resultado deste harness não altera o P1 real (`migrationSourceEligible:false`).

## Reprodução e revisão

Comando focado: `node --test tests/legacy-v0-synthetic-harness.test.mjs`. @qa deve revisar a fidelidade do oráculo, variantes e privacidade; @architect deve revisar a fronteira de confiança antes de qualquer plano. O teste deve continuar test-only até a Story estar `Ready` e a política de credenciais ser decidida.

Em Node `v26.14.0`, o teste focado passou **7/7**. `npm run lint` passou (seis informações preexistentes, nenhum erro), `npm run typecheck` passou, `npm test` passou (**2.291 testes, 2.196 PASS, 95 skips, zero falhas**) e `npm run build` passou. `git diff --check` passou no commit candidato; QA e arquitetura aprovaram apenas a integração local deste harness. Esses gates comprovam somente o código e as fixtures locais desta revisão; não fecham AC1–6 nem os vetores restantes.

### File List

- `tests/helpers/legacy-v0-synthetic-harness.mjs`
- `tests/legacy-v0-synthetic-harness.test.mjs`
- `docs/qa/story-1-1-2-v0-harness-20261204.md`
- `docs/stories/1.1.2.story.md`
