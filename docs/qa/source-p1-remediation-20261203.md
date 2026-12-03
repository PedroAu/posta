> Revisão independente encontrou flakiness nas duas provas de interrupção deste freeze: o prazo de0,2s podia expirar antes do claim/READY. Os PASS abaixo são históricos, não reproduzibilidade comprovada. Correção somente de harness e repetições: `source-p1-ready-sync-20261203.md`. Payload produtivo e hashes SSM permanecem iguais.

# P1 diagnóstico — correções B1/B2, 03/12/2026

**Estado: candidato; `executionReady:false`, `migrationSourceEligible:false`. Não executado em AWS ou na fonte real.**

Substitui os bytes do freeze `1b7367f` apenas para nova revisão. O parecer BLOCK histórico `618aefe` permanece válido para aquele freeze e não foi alterado. GO arquitetural da alternativa sem subprocessos não é autorização de execução. Worktree isolada `/private/tmp/posta-source-p1-envelope-20261203`; sem integração em main.

## Correções e contrato

- B1: os códigos primários estáveis SQLite BUSY=5 e LOCKED=6 são locais; o callback não consulta atributos inexistentes no CPython3.9.25. A versão ensaiada não exporta nenhum dos dois atributos. Teste BUSY real e cópia WAL passaram.
- B2: o entry usa somente shell → GNU timeout `--foreground` → Python. O Python não inicia subprocessos em pré/pós-observação, backup, restore, erro ou reconciliação. Não chama `collector.collect`, Docker/systemd ou `inventory.query`; P0 histórico permanece byte-idêntico. Hook de auditoria instalado antes de carregar os módulos recusa tentativas de criação de processo. É defesa adicional dos caminhos Python revisados, não sandbox contra código nativo/root.
- Observações antes/depois preservam boot, cadeia/FDs/filesystem/mount, runtimes e linhas completas dos processos históricos (PID/startTick/UID/cgroup/namespaces/exe). Roots provenientes de P0 não são identidade Docker atual. Pins indispensáveis ausentes/divergentes fecham antes de claim/SQLite, sem procurar outro alvo.
- Docker/systemd atuais e `containerIdentityStable` são null/unknown. `/proc` parcial, seleção ancestor_not_observed, versão Node null e ABA continuam limitações. Não declarar P0 inteiro revalidado, ausência de escritores, frescor ou contenção P2.
- `--foreground` é necessário aqui: sem ele, o SIGKILL de GNU timeout pode também matar timeout e deixar o único Python zumbi sem reap pelo PID1 da fixture. Com nenhum descendente permitido, timeout sinaliza e recolhe diretamente Python; as contraprovas confirmaram PID ausente. Morte simultânea do timeout/guard/SSM/kernel não foi provada: claim permanece incerto, não há retomada nem afirmação de limpeza garantida.
- Budgets anteriores mantidos: snapshot16MiB, RLIMIT_FSIZE32MiB por arquivo (não quota física agregada), memória512MiB, CPU120s, timeout240s+5s, plugin270s, stdout20k, mínimo livre1GiB. Backup lógico não protege contra administrador malicioso.

## Pacote exato para nova revisão

- snapshot: `PostaSourceP1Snapshot-9bec6eb8e2263ff7` v1, 33350 bytes; SHA-256 `9bec6eb8e2263ff77d00be9bbb438cd5143f8ca2e4e174a5a1e073e2699ceabd`.
- reconcile: `PostaSourceP1Reconcile-fee1e6b326c8c423` v1, 33313 bytes; SHA-256 `fee1e6b326c8c423ca35bb25f62f1df356c21e877126ebd46f51a7e74252576c`.

Bundle SHA-256 `6b5e2e0848f687920935d940538944dec9f7dddb5aafbd4a9edfc05e0115ba3a`. Manifesto e todos requests/documentos/policies regenerados deterministicamente. Hashes locais ainda precisam corresponder ao readback AWS em execução futura especificamente autorizada.

IAM: duas policies somam963 caracteres compactados;8583 históricos +963 =9546/10240, folga694. Requer inventário atual e bloqueio por excesso/ausência de autoridade. Não remover policy/documento antigo automaticamente. Cleanup, S3/backup externo, contenção, migração e envio não integram este pacote.

## Evidência local reproduzível

- Runtime: CPython3.9.25 / SQLite3.40.0, ambos atributos SQLITE_BUSY/LOCKED ausentes. Imagem base `python:3.9.25-bookworm@sha256:ff12c273af1e1814efcd8dfdefe16a70a4d901afe94dce721ffed8a34176f285`; SQLite oficial `sqlite-autoconf-3400000.tar.gz` SHA `0333552076d2700c75352256e91c78bf5cd62491589ba0c69aed0a81868980e7`; Dockerfile em `tests/runtime/Dockerfile.p1-python39`.
- Construção: colocar o tar oficial no contexto como `sqlite-autoconf-3400000.tar.gz`, copiar esse Dockerfile e executar `docker build -t posta-p1-python39-sqlite340:20261203 <contexto>`. Build local manifest digest `sha256:3a1a2ba55d858c61dce82b523ba5cee771a8b8c475b733267fb591f794e1f905`. Log `/tmp/posta-p1-python39-build.log`. Equivalência de versões/API não prova identidade do binário real do host.
- Testes finais:15 núcleo +9 envelope +4 entrada = **28/28 PASS**, Linux, rede desabilitada e workspace readonly. Log `/tmp/posta-p1-remediation-tests.log`. Entrada instrumentada usa DB WAL sintético e metadata/pin/caminhos de fixture, módulos/hash do bundle preservados; timeout reduzido para0,2s+0,2s. Não é execução do request host real.
- Entrada: sucesso/restore/reconciliação; tentativa de subprocesso recusada; erro do coletor local real sem claim; timeout TERM→KILL com claim incompleto e PID ausente; SIGKILL do Python com claim e PID ausente; retry e reconciliação incompleta recusados. Nenhum dado de contato aparece no stdout/stderr. Teste de reconciliação existente recusa qualquer abertura SQLite.
- Gerador check, lint (6 infos existentes), typecheck e diffcheck PASS. npm test geral não duplicado: gate convergido permanece pendente após integração autorizada.

## Revisões ainda necessárias

- [x] B1/B2 corrigidos e contraprovas locais terminais.
- [x] Runbook §4 item1 e gate antigo Story1.2 revisados explicitamente para P1 diagnóstico, sem marcar P2 concluído.
- [ ] Re-QA independente e parecer arquitetural sobre estes hashes.
- [ ] Gate geral convergido e eventual integração, separadamente autorizada.
- [ ] Autorização específica para P1 e reconciliação opcional; novo inventário IAM/alvo/limites e readback exato antes de publicar/executar.

O pacote não muda o estado operacional do Posta e não habilita envio/agendamento produtivo.
