# Story 1.1.1 — QA independente do recorte 6a multiprocessos

Data: 04/12/2026. Revisão do commit `fbce3ed` em worktree isolada, antes da integração local. Escopo: recuperação de uma tentativa PENDING por processos novos sob o mesmo `flock` cooperativo. Nenhum código produtivo, AWS, banco real ou envio foi exercitado.

## Decisões separadas

| Gate | Parecer QA | Alcance |
| --- | --- | --- |
| Integrar exatamente o recorte 6a de fixture/teste e seus registros | **GO/PASS local** | O novo teste observa tentativa concreta de adquirir lock ocupado antes de matar o primeiro recuperador, depois prova replay único da tentativa original em processo novo. Os testes dirigidos e regressões passaram. |
| Aceitar AC3/AC6 da Story 1.1.1, concluir a filha ou usar o lock como fence operacional | **BLOCK** | O ensaio usa mesmo diretório/host e participantes cooperativos, origem e witness sintéticos. Não prova Workerd/DO externo em voo, custódia independente, escritor não cooperante, troca de diretório/host, power loss ou matriz integral de ACs. Status `InProgress` local é apropriado. |
| Grants, ACK, remoção de barreira, envio ou produção | **BLOCK** | Os oito gates da observação e do resultado continuam falsos; não houve interface produtiva ou autorização externa. |

## Oráculos confrontados

1. O owner original reserva avanço e morre `SIGKILL` em `after-reserve`; a tentativa permanece PENDING. Standby aberto antes da reserva tinha observado `CURRENT`; sua tentativa de adotar a pendência retorna `UNKNOWN`, com oito gates falsos e nenhum novo efeito na origem.
2. O primeiro recuperador novo adquire a seção crítica, grava o efeito de origem e emite `held-source` ainda antes do witness. O segundo, com scope/owner distintos, pede reconciliação e emite `lock-contended` somente após `lock.withGlobalLock` rejeitar a aquisição antes de invocar o callback, com a mensagem `Fencing indisponível ou em uso.`. O teste espera esse sinal **antes** do `SIGKILL` do primeiro. O diretório temporário é exclusivo desse caso; uma falha genérica posterior ao callback não produz o sinal.
3. Depois da morte, o segundo recuperador confirma a mesma `attemptId`. A reabertura fria encontra revisão 4, sem `pendingAttemptId`, origem com um efeito e witness com dois no total (bootstrap + confirmação). O RESULT vincula `executionFence.mode=recovery`, `predecessorScopeId` ao owner original e owner/scope ao segundo recuperador. A consulta repetida é `EXACT_REPLAY`; os oito gates seguem falsos.
4. `worker(t)` registra cleanup com `SIGKILL` para filho remanescente e `waitExit` com prazo, antes de remover o diretório. Após a suíte dirigida, a consulta local de processos não encontrou `synthetic-continuity-composition-process.mjs` remanescente. Isso confirma o teardown nesta execução, não monitoramento contínuo.

O sinal é instrumentação **somente do helper de teste**, não telemetria ou prova de exclusão host-wide. A mensagem de erro pode indicar falha do helper de aquisição em outros contextos; neste caso o primeiro recuperador havia adquirido o mesmo lock em diretório exclusivo e o segundo observou a recusa enquanto ele estava suspenso na seção. O lock é advisory: não bloqueia escritor legado, outro host nem troca de diretório; também não cancela chamada externa já iniciada.

## Gates reproduzidos e limite

Em Node 26.14.0, repeti `node --test tests/spool-key-continuity-composition.test.mjs`: **20/20 PASS**, zero skips. Repeti recovery, continuidade operacional, lock cooperativo e árbitro local: **37/37 PASS**, zero skips. `git diff --check c181766..fbce3ed` passou. Os SHA-256 dos dois arquivos executáveis coincidem com o relatório do autor: helper `808ab4b64f013fff9a51f752d273fb393e88eb9d90e2b8585a5eaf5e73176779` e teste `126d14e8aa039662a167813ba910678108416353656775385458e099bc1da609`.

Conferi os seis logs do autor por SHA-256 com [relatório 6a](continuity-pilot-slice6a-20261204.md): focado 20/20, regressão 37/37, lint/typecheck/build exit 0 e `npm test` **2.349 testes, 2.203 PASS, 146 skips, zero falhas**. Não repeti `npm test` integral: as mudanças estão no helper/teste de fixture e os testes relevantes foram reproduzidos no commit exato. Esses gates não provam contenção real, autoridade externa ou aceite AC3/AC6.

**File List QA:** este parecer e `docs/stories/1.1.1.story.md` (seção `QA Results` apenas). Status, checklist e File List de @dev não foram modificados por QA. Sem AWS, push, ACK ou envio.
