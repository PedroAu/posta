# Reavaliação P1 remediado — 03/12/2026

Freeze examinado: `1579951f80ed68dbc05252758bae3999ab4621ee`, worktree `/private/tmp/posta-source-p1-envelope-20261203`, preservada limpa. Referência: BLOCK `618aefe` e decisão sem subprocessos `9faf0e7`. Revisão local, sem AWS, banco real, serviço ou modificação do pacote.

**GO arquitetural do código remediado B1/B2; BLOCK do aceite final desse freeze para QA/apresentação específica até corrigir a fixture de timeout e renovar a evidência.** Não foi encontrado novo bloqueador produtivo. `executionReady:false` e autorização específica continuam pendentes.

- B1 corrigido por códigos SQLite locais 5/6. Repeti os testes na imagem exata `sha256:3a1a2ba55d858c61dce82b523ba5cee771a8b8c475b733267fb591f794e1f905`, CPython3.9.25/SQLite3.40.0, com ambos atributos ausentes. Núcleo15/envelope9 passaram. Isso qualifica versões/API sintéticas, não identidade binária do host.
- B2: entry shell→timeout `--foreground`→Python; hash do Python conferido no processo, audit hook instalado antes dos módulos. Pré/pós-observação não chamam `collector.collect`/`inventory.query`/Docker/systemctl; funções históricas permanecem no bundle mas não são alcançadas pelo fluxo P1. Reconciliação apenas lê arquivos. Hook é defesa dos caminhos revisados, não sandbox contra código nativo/root.
- Pins locais mantidos: boot, source chain/dev/ino/mode/nlink, mounts, espaço/staging, runtime e linhas dos processos históricos. Docker/systemd atuais e containerIdentityStable são null; origem P0 histórica não é identidade Docker atual. Runbook §4.1 e Story1.2 delimitam explicitamente diagnóstico sem ABA/frescor/exclusão de writers. Fonte não se torna elegível a P2.
- Verifiquei hashes de fontes, manifestos, conteúdo descomprimido de ambos bundles, igualdade CreateDocument.Content/documento e requests. Snapshot: `9bec6eb8e2263ff77d00be9bbb438cd5143f8ca2e4e174a5a1e073e2699ceabd`, 33.350 bytes. Reconcile: `fee1e6b326c8c423ca35bb25f62f1df356c21e877126ebd46f51a7e74252576c`, 33.313 bytes. Bundle: `6b5e2e0848f687920935d940538944dec9f7dddb5aafbd4a9edfc05e0115ba3a`.
- IAM recalculado963 caracteres, total histórico9.546 e folga694; inventário atual/readback continuam obrigatórios. Budgets, risco de I/O/WAL/SHM, ausência de quota física agregada, privacidade de saída, claim exclusivo e proibição de novo snapshot após resultado incerto permanecem os mesmos.

## Falha reproduzida do harness e contraprova

A execução combinada original resultou em **26 PASS/2 ERROR**; repetir somente os quatro testes de entry também resultou em **2 PASS/2 ERROR**. Em `tests/source_p1_entry_test.py:76/82`, o arquivo `pid` não existia: o prazo global de0,2s podia encerrar o entry antes de alcançar `held`/claim. Não aceitar essas execuções como prova de TERM→KILL ou SIGKILL após intenção. Os logs são preservados; não substituem nem ocultam os28PASS informados pelo autor.

Executei um runner separado que conserva módulos/fontes/hashes do bundle e os mesmos inputs sintéticos do teste. Somente a fixture temporal foi corrigida: prazo de startup240s; `READY` emitido depois da instalação do handler SIGTERM-ignore; driver exige READY e `00-intent.json` antes de enviar SIGALRM ao PID `/usr/bin/timeout`, identificado como pai do Python. A grace de0,2s continua reduzida somente no teste. Verifica ausência de Python **e** timeout após reap. O caso de self-SIGKILL conserva startup240s e mata depois da intenção, pelo próprio fluxo.

Resultado independente: **4/4 PASS** em3,881s, rede desligada, candidato e runner montados readonly. Cobriu sucesso/restore/reconcile, recusa de spawn, erro da observação local, TERM→KILL após intenção, self-SIGKILL, PID ausente e retry/reconcile incompleto recusados. Morte do próprio timeout/guard/kernel permanece desconhecida, conforme campo explícito do relatório; não há autorização de retry. A fixture positiva continua substituindo metadados host por dados sintéticos, e não demonstra P0 atual nem uma execução no alvo.

Runner preservado em `docs/qa/source-p1-deterministic-entry-probe-20261203.py`; executado em `posta-p1-python39-sqlite340:20261203`, com candidato em `/workspace`, runner em `/review.py`, comando `python3 -B /review.py`. Logs comprimidos e hashes estão em `source-p1-rereview-20261203-hashes.json`.

## Próxima ação

O @data-engineer recebeu o runner/log e deve incorporar a sincronização determinística ao teste, manter os payloads/document hashes, repetir a suíte e congelar novo commit de harness/evidência. QA independente confere esse novo freeze antes de apresentar aprovação específica. Se só testes/docs mudarem, não regenerar nem alterar documentos sem necessidade. Não repetir operações externas para qualificar uma fixture. Este parecer não solicita nem concede execução P1.
