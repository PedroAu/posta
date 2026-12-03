# Supervisor FD6 e operação principal — ensaio integrado local

Data: 2026-12-02. Story 1.1. Resultado do recorte: **PASS**, com limites abaixo.

## Evidência

Comando: `python3 tests/linux/run-operational-v2-systemd-composition-fixture.py --domain-operation`.

Rodada final mensurada `domain13`: exit 0, cinco serviços ativos por 25 segundos, sem unit falha; supervisor com watchdog de 3 segundos. Artefato estruturado e hashes: `operational-v2-main-scope-systemd-20261202.json`. A amostragem de `WatchdogTimestampMonotonic` a cada 150ms observou 20 timestamps distintos e maior intervalo de 1,942201s, abaixo do limite de 3s. A medida pode saltar heartbeats e não estabelece limite universal de desempenho nem tempo individual de cada varredura.

O launcher real abre main FD4, pin FD5 e sessão autenticada FD6; o supervisor verifica processo, geração, invocação, release e inodes antes de emitir e encerrar o escopo. A operação percorreu reserva, commit SQLite, encerramento do escopo e confirmação pela autoridade via dispatcher Python e mTLS. A leitura posterior mostrou uma linha de auditoria, um epoch atual e head posição 1/versão 44. O backend sintético confirmou posição 1/versão 44 e ledger CONFIRMED; registrou observeHead1, reserve1, observe2 e confirm1. O teste exige concordância entre estado remoto e local.

O entry instalado na fixture tem uma chamada consent-grant acrescentada somente à cópia temporária do input do empacotador. O empacotador e instalador reais selam esses bytes; a seleção dessa prova é `4594d9bd8c0128cdf698c8c3ddf8dceede176076d363cedd68284f9bc237dd35`, release `89f382f9fe525e5dbbc542d01e48d32f1b202655c73fa9c86e7586b2dbf27ccd`. Isso ainda não é o ingresso aplicativo FD7. O baseline anterior `operational-v2-systemd-convergence-20261202.json` permanece distinto e não é promovido para os novos bytes.

## Correções comprovadas

- Main e anchor próprios, com gênese coerente no handover da autoridade.
- Provisionamento administrativo explícito do ledger dispatcher, antes do systemd, sob UID/GID do serviço. Segunda tentativa é recusada; não existe criação automática no caminho de requests.
- Materialização de endpoint mTLS sintético privado, com mediator produtivo e estado condicional da fixture. Somente o namespace Docker sem rede é usado.
- Eliminação da segunda inspeção idêntica no mesmo request scope; idle continua verificando. Heartbeat é emitido após a inspeção externa válida, antes da nova inspeção do scope. Stop/identidade são rechecados ao fim da inspeção, sem emitir grant depois de revogação observada.
- Diagnóstico dispatcher inclui tipo e localização do erro, sem mensagem, payload ou variáveis locais.

## Validação

Python afetado: 82 testes, 75 PASS e 7 skips específicos da plataforma no macOS. Regressão de watchdog/scope/bootstrap: 62 PASS antes das contraprovas adicionais QA. QA reportou 102 testes supervisor, 101 PASS e 1 skip. Lint PASS. QA independente material main: 6 PASS em Linux com processos e descritores reais, seleção pré-validada no harness. As suítes JS, typecheck e build são registradas pelo especialista no relatório `operational-main-executor-scope-20261202.md`.

## Limites e próximo recorte

Autoridade é sintética, ingresso temporário, nenhuma chamada AWS nem envio. `productionReady=false`, `authorityExternalVerified=false`. Esta rodada comprova somente o percurso feliz de consentimento sob supervisor real. Perda de confirmação, contenção, nova composição e reconciliação integrada ainda estão em implementação. O ledger local preserva dirty e recusa sucessora por O_EXCL; não há autorização para apagá-lo como atalho de recuperação. O ingresso FD7, scheduler e envio externo permanecem pendentes.
