# QA independente — oráculo V07 de consentimento e supressão

**Candidato:** `3415fa3`, Story 1.1.2 `Draft`. **Decisão:** GO somente para integrar o oráculo e os testes sintéticos locais; BLOCK para `Ready`, AC1–6 completos, plano selado, P1 real elegível, seleção, ACK, agenda e envio.

## Revisão do escopo

O DDL V0 contém `contacts.consent INTEGER NOT NULL` sem `CHECK(0,1)` e `suppressions(tenant,email)` sem FK para `contacts`. O novo código fica em `tests/helpers/legacy-v0-synthetic-harness.mjs`: primeiro preserva os gates existentes de catálogo, classes SQLite, valores da amostra e vínculos de jobs; depois conta bits fora de 0/1 e relações ausentes ou órfãs da **amostra sintética**. A resposta pública contém apenas `UNKNOWN` e razões fixas, sem linhas. `consent=0` permanece valor histórico, não concessão operacional.

Os hashes de `tests/fixtures/legacy-v0.sql`, harness e teste do autor conferem com o handoff: `7e931d95…`, `160f35e3…` e `3e97860d…`. `git diff 3415fa3^ 3415fa3 -- server src scripts packages bin infra .aiox-core` foi vazio. Não houve leitura da fonte P1 real, conversor, destino 0018 ou API AWS.

## Contraprovas e gates

| Verificação | Resultado |
| --- | --- |
| Foco do autor em Node 26.14.0 e Docker `node:22.23.5-bookworm`, sem rede | 16/16 PASS em cada ambiente. |
| `tests/qa-legacy-v0-v07.test.mjs` em ambos os ambientes | 2/2 PASS em cada ambiente: `consent=0` permanece `LEGACY_UNANCHORED` com gates falsos; bit 2/−1, supressão ausente, tenant/email divergente e linha adicional FK-clean dão `UNKNOWN` com razão exata, bags tipados iguais antes/depois e resposta sem email/tenant/id sensível. |
| `npm run lint`, `npm run typecheck`, `npm run build` | Exit 0; lint com seis informações preexistentes. |
| `npm test` | 2.359 testes; 2.213 PASS, 146 skips, zero falhas. Log `/private/tmp/posta-v07-qa-npm-test-20261204.log`, SHA-256 `dfffa563170d6ddacc35ec98d540af66e9db90675b637d010001d0fc4b013233`. |
| `git diff --check` | Exit 0. |

O teste QA reproduz as classes de falha por um caminho separado do teste do autor e exige a razão única prevista para cada mutação. O uso de `PRAGMA foreign_key_check` confirma que a recusa é do oráculo lógico, não de uma FK declarada. Não há regra global de pareamento 1:1: uma supressão histórica sem contato pode ser legítima, mas falta política versionada para promovê-la. O teste não inventa consentimento atual nem limpa dados.

SHA-256 do teste QA `tests/qa-legacy-v0-v07.test.mjs`: `37fc41552aa3b8a1576211ef68e0f0b5abbcb64e2edaea1b376571af85c3b633`. A suíte Python não foi repetida nesta worktree porque nenhum arquivo Python mudou; o gate integrado precisa conferir o conjunto após o cherry-pick.

## Limite do GO

Este gate não verifica todas as linhas, épocas, credenciais ou vínculos possíveis do V0; uma combinação não coberta continua sem política operacional. O manifesto sintético conserva `planSealed:false` e os quatro gates falsos. O match de catálogo do Snapshot P1 não revela dados de linha, writer ou autoridade. QA funcional da conversão, baseline, concorrência/crash, seleção e envio permanece pendente; a Story continua `Draft`.

### File List desta QA

- `tests/qa-legacy-v0-v07.test.mjs` — contraprovas independentes da amostra V07.
- `docs/qa/story-1-1-2-v07-suppression-qa-review-20261204.md` — decisão e limites QA.
- `docs/stories/1.1.2.story.md` — somente QA Results, sem alterar File List ou lifecycle.
