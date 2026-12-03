# P1 — sincronização determinística das contraprovas de interrupção

Estado: candidato diagnóstico, `executionReady:false`, `migrationSourceEligible:false`. Sem AWS, fonte real ou integração em main. Corrige somente o harness e a evidência do freeze1579951; código produtivo, bundle, policies, requests e documentos SSM são byte-idênticos.

## Achado e correção

A revisão arquitetural independente obteve26PASS/2ERROR: o timeout de0,2s podia terminar antes de o fixture gravar o PID. Ausência de PID não demonstrava interrupção depois do claim. O PASS original fica preservado como histórico, mas não é usado como prova de repetibilidade.

O harness agora mantém240s de startup no comando instrumentado; apenas a tolerância entre TERM/KILL é0,2s. Dentro do ponto bloqueado, verifica `00-intent.json`, ausência de descendentes Python e instala SIGTERM ignorado antes de gravar READY. O driver tem orçamento separado de15s para observar READY: falha antes de READY é falha do teste, nunca prova aceita. Em seguida confirma claim incompleto, lê PPID de Python, confere `/proc/PPID/exe` contra `/usr/bin/timeout` e envia SIGALRM ao timeout real, exercitando seu caminho TERM→KILL. Aguarda saída e exige ausência de ambos PIDs.

O caso self-SIGKILL conserva240s e5s; verifica claim e grava READY antes da morte, sem prazo reduzido que possa interceptar startup. Segunda tentativa e reconciliação incompleta seguem recusadas. O driver sintético pode criar/recolher seu grupo de testes; isso não pertence ao P1. O P1 continua apenas timeout→Python, com audit hook recusando subprocessos e nenhuma consulta Docker/systemd. Morte do próprio timeout/kernel permanece desconhecida: não há garantia absoluta de cleanup nem autorização para repetir.

## Evidência

Mesma imagem local `posta-p1-python39-sqlite340:20261203`, manifest SHA `3a1a2ba55d858c61dce82b523ba5cee771a8b8c475b733267fb591f794e1f905`, construída pelo Dockerfile já pinado. CPython3.9.25/SQLite3.40.0; constantes SQLITE_BUSY/LOCKED ausentes. Rede desabilitada, workspace readonly, somente bases WAL sintéticas.

Três repetições completas, cada uma15núcleo+9envelope+4entrada: **28/28 PASS por rodada,84 execuções PASS, zero skips**. Log `/tmp/posta-p1-ready-repeated-tests.log`. Tempos das baterias de entrada:1,323s;1,250s;0,871s. Essas repetições não equivalem a teste do host remoto.

Gerador check e diffcheck PASS; lint/typecheck repetidos. npm test geral não duplicado para este ajuste Python de teste/documentação; gate convergido continua separado.

## Hashes preservados

- Snapshot `PostaSourceP1Snapshot-9bec6eb8e2263ff7`, SHA256 `9bec6eb8e2263ff77d00be9bbb438cd5143f8ca2e4e174a5a1e073e2699ceabd`.
- Reconcile `PostaSourceP1Reconcile-fee1e6b326c8c423`, SHA256 `fee1e6b326c8c423ca35bb25f62f1df356c21e877126ebd46f51a7e74252576c`.
- Bundle `6b5e2e0848f687920935d940538944dec9f7dddb5aafbd4a9edfc05e0115ba3a`.
- IAM projetado9546/10240, folga694; inventário atual obrigatório, sem remover policies antigas.

Manifesto de evidência `source-p1-ready-sync-20261203-hashes.json` prende o novo teste, documentos, código produtivo e log. O manifesto SSM não foi regenerado porque nenhum de seus inputs mudou.

- [x] Harness sincronizado,84 execuções terminais e ausência de alterações produtivas conferida.
- [ ] Re-QA/@architect sobre novo freeze.
- [ ] Autorização específica futura para qualquer execução P1; diagnóstica, não contenção/migração/envio.
