# QA independente — crash entre commit do main e marcação do spool

Data:03/12/2026. Snapshot congelado de @app_release. **Ensaio original PASS e ensaio independente PASS**, Node22.23.5/Linux UID1000, Docker sem rede. Dois hashes congelados conferidos. AST Python do runner QA PASS. Nenhum defeito confirmado; nenhuma fonte de produção ou do autor alterada por QA.

## Cronologia demonstrada

O main reduzido da fixture é criado e recebe genesis **antes** da submissão pelo staging, diferentemente do ensaio anterior. O main executor usa resourceKind main e requireScopedGuard:true. `createBoundPrivateAsyncRecovery` recebe o runner original; o registro privado confere conexão, installation/policy/generation/epoch e store diferente do spool, e injeta a guarda de escopo no executor. Isso é uma composição experimental, não o loader operacional V3.

O hook de interrupção fica na autoridade sintética do spool, na chamada reserve de replay-spool, antes de encaminhá-la à implementação. A chamada só chega depois de executar o replay principal. O ensaio original observa uma submissão concorrente recusada nesse ponto, publica o marcador e espera SIGKILL.

O runner QA `tests/linux/run-qa-ingress-bound-recovery-crash.py` não confia apenas no nome desse marcador: enquanto o writer continua vivo, abre outras conexões SQLite somente leitura e exige:

- Um marcador de replay aplicado, uma auditoria e uma supressão já visíveis no main.
- Head principal em posição1 e autoridade principal sintética CONFIRMED, sem operation_id, com versão/commitment iguais ao head; exatamente uma entrada no journal principal.
- Uma intenção pending no spool, ordem1 ligada ao mesmo ID e uma barreira POSTA_INTERNAL_REPLAY_BARRIER_V1 persistida.
- Nenhuma operação replay-spool ainda encaminhada ao log da autoridade sintética do spool.

Após SIGKILL confirmado pelo código de término, os snapshots lógicos selecionados de main, spool e autoridade permanecem iguais. Duas execuções sucessivas de reopen em processos novos recusam drain e novo ingresso, deixam a intenção pending e conservam a barreira e todos os registros observados sem duplicação. Os snapshots incluem contatos/jobs/épocas/auditoria/supressões/marcador aplicado, envelope/ordem/barreira, heads/journals e estado/log das autoridades locais. Todas essas observações foram somente leitura; não houve alteração ou remoção de barreira/ledger para permitir continuar.

## Exclusão, ACK e envio

A submissão concorrente original usa o mesmo coordenador e o lock booleano da fixture dentro do mesmo processo. A recusa observada não prova exclusão entre processos, flock, supervisão ou fence do host. As reaberturas são seriais e comprovam o bloqueio persistente, não disputa simultânea de writers.

A submissão inicial verifica503/ackfalse no IPC. Não existe servidor HTTP neste ensaio. clean/ack/sendfalse no resumo final são declarações da fixture; as rotas de replay/ingresso permanecem bloqueadas e o recovery não retorna sucesso limpo. Não há sender configurado/chamado; o cenário executa alterações SQLite com rede desativada. Nenhum envio ocorreu, sem afirmar prontidão ou autorização produtiva.

## Limites

A interrupção acontece depois do commit e da confirmação principal e antes de encaminhar a reserva de marcação do spool. Não cobre todas as janelas de commit/confirm, perda de resposta, crash durante marcação, falha física de disco ou SNS. Main preexistente neste cenário significa anterior ao ingresso e ao SIGKILL, ainda com schema reduzido e chaves/genesis sintéticos. As autoridades são tabelas SQLite locais; attestations e locks são de teste. Não há autoridade externa corrente, witness, IAM/AWS, supervisor ou seleção de geração produtivos.

O bloqueio posterior é o resultado esperado. Não foi criada ou exercitada reconciliação autorizada para completar spool applied, limpar barreira ou retomar envio. Portanto a evidência sustenta preservação e recusa, não recuperação operacional concluída. AC da Story0.2 e AC9 permanecem pendentes.

## Evidências

- Original: `/tmp/posta-qa-bound-crash-original.log`.
- QA: `/tmp/posta-qa-bound-crash-independent.log`.
- Comando por runner: `docker run --rm --network none --pids-limit 32 --user 1000:1000 -v /Users/pedroaugusto/Documents/Pedro/Emails:/workspace:ro -w /workspace node:22.23.5-bookworm python3 tests/linux/<runner>.py`.
- Runners: `run-ingress-bound-recovery-crash.py` e `run-qa-ingress-bound-recovery-crash.py`.

Nenhuma ação antes bloqueada por revisão automática foi repetida/adaptada; nenhuma suíte geral ou benchmark duplicado. File List QA: runner próprio, este relatório, `docs/qa/ingress-bound-crash-independent-20261203-hashes.json`, bloco QA da Story0.2.
