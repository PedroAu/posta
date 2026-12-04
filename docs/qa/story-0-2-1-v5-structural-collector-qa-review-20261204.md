# Story 0.2.1 — QA independente do coletor estrutural V5 `ed5b1a2`

Data: 04/12/2026. Revisão em worktree QA isolada do commit `ed5b1a230e0f137be9619a4dce1375a6080fbc5c`, antes da integração local. Escopo: coletor Linux **não selecionado** em `tests/linux/`, testes, [relatório do autor](story-0-2-1-v5-structural-collector-slice-20261204.md) e Story. Sem AWS, host real, release V5, FD6 runtime, grant ou envio.

## Decisão

**BLOCK para integrar o commit exato.** Um `fdinfo` epoll real com a linha base `ino:` removida é aceito por `capture_process`; o relatório afirma que `pos/flags/mnt_id/ino` são obrigatórios e que `/proc` parcial resulta em `IncompleteInventory`. O código exige apenas `pos/flags/mnt_id`. É uma lacuna executável de completude do snapshot, embora o módulo ainda não esteja selecionado.

**Correção mínima para novo gate:** exigir a linha base `ino:` exatamente uma vez, com formato/domínio compatíveis com o perfil revisado, ou justificar documentalmente por que esse campo é opcional em uma ABI explicitamente pinada. Acrescentar negativo de linha ausente ao teste do autor; então repetir os testes focados e solicitar re-review. Não há autorização de seleção, `mode(runtime)`, AC1–6, grants, ACK ou envio em qualquer hipótese desta revisão.

## Contraprovas e comportamento observado

| Caso | Resultado em Linux `node:22.23.5-bookworm` |
| --- | --- |
| Suíte do autor | **5/5 PASS**, inclusive watch desconhecido, duplicado, ordem trocada, `sdev` inválido, flags duplicadas/inválidas, ABI desconhecida declarada e PID ausente do cgroup. O snapshot da fixture tem cinco papéis Python + supervisor, oito FDs por processo e oito PIDs no cgroup, incluindo harness; isso não é a release de cinco processos. |
| `fdinfo` epoll parcial | O fixture real continha `ino:` base. Removi somente essa linha via patch de `_read`; `capture_process` **retornou snapshot com oito FDs**, sem `IncompleteInventory`. O [teste QA versionado](../../tests/qa_spool_v5_structural_collector_review_test.py) exige recusa e falha no commit revisado: `AssertionError: IncompleteInventory not raised`. |
| Mudança de cgroup entre passagens | Negativo QA passou: membro adicional na segunda leitura gera `IncompleteInventory`. A checagem de subconjunto na primeira leitura é intencionalmente diagnóstica, sem veredito de população exata. |
| Mudança de identidade de FD na segunda passagem | Negativo QA passou: inode alterado no primeiro FD relido gera `IncompleteInventory`. Isso detecta divergência observável, não ABA transitório entre leituras. |

O arquivo QA contém três testes; no commit atual **2 PASS/1 FAIL esperado**. Log da execução Docker sem rede e com mount somente leitura: `/tmp/posta-021-qa-structural-counterproof-20261204.log`, SHA-256 `0c0106500adb08db1107759dc65f298bc892dc68119c98f2d57d1fc5f170ce8c`. Teste QA SHA-256 `2948841b44f21e2eb79dbb424d1846bb3ed90963246c3fb42d61cdff9c5883eb`.

## Rastreio do relatório do autor

Os hashes dos logs focado, regressão, Python host/base e npm coincidem com o relatório. A regressão Python focada registrou 37 PASS/um skip; lint/typecheck/build exit 0 e npm 2.351 testes/2.205 PASS/146 skips/zero falhas. O `npm test` não executa o coletor Python; a prova Linux final foi separada. O gate Python geral **não passou**: um erro do empacotador foi reproduzido pelo autor no commit base exato `2387a10`, então não o atribuo ao coletor nem o conto como PASS. O Docker Python integral também não constitui gate: imagem/dependências e mount read-only produziram falhas ambientais documentadas.

O relatório do autor é correto ao separar a fixture Python de seis processos da topologia Node + quatro helpers, ao manter `candidateV5:false`/`selectionAllowed:false` e ao recusar que `capture_phase` produza policy, `True`, scope ou grant. O módulo não tem call site em `server/`, `scripts/` ou `infra/`. Também não prova source/InvocationID pinados, closeB/handoff/probes, cgroup exclusivo da unit, OFD/ABA ou policy de Node/SQLite por fase. O parâmetro ABI tem default Linux 12:20/glibc; antes de selecionar uma composição, o perfil do ambiente executado deve ser pinado e validado, sem presumir que o default atesta a plataforma.

`git diff --check 2387a10..ed5b1a2` passou. Não repeti suítes gerais porque o finding está no parser Python e tem contraprova focada real. Nenhum arquivo do dev ou da integração foi alterado.

**File List QA:** `tests/qa_spool_v5_structural_collector_review_test.py`, este parecer e `docs/stories/0.2.1.story.md` (`QA Results` apenas). Status `InProgress`, ACs e checklist de @dev permanecem intactos.
