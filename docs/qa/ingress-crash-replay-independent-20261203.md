# QA independente — crash após persistência e replay de ingresso

Data:03/12/2026. Revisão do snapshot congelado de @app_release. **Ensaio original PASS e ensaio independente PASS**, Node22.23.5/Linux UID1000, Docker sem rede. Dois hashes congelados conferidos. AST Python do runner próprio PASS. Nenhuma fonte de outro agente ou produção alterada; nenhum defeito confirmado.

## O que foi exercitado

O writer cria os dois extremos de staging por socketpair, no mesmo processo Node, e persiste um descadastro sob a autoridade SQLite sintética da fixture. Só após a persistência confirmada e a resposta IPC com httpStatus503/ackfalse ele publica o marcador em stdout. O runner então confirma o término por SIGKILL e inicia outro processo. Esse processo reabre spool/autoridade, reconhece a repetição como duplicata, cria um main sintético e aplica o replay; segunda drenagem aplica zero.

O runner independente `tests/linux/run-qa-ingress-spool-crash-replay.py` usa o mesmo child congelado e acrescenta observação SQLite somente leitura:

- Antes do SIGKILL: uma intenção pending, ordem1 vinculada ao mesmo ID, nenhum conflito; main.sqlite ainda não existe.
- Após o SIGKILL: todas as colunas de negócio da intenção e a ordem permanecem idênticas.
- Um processo com NODE_ENV=production recusa a fixture antes de criar main ou alterar o spool.
- Após replay no processo novo: continua existindo uma única intenção/ordem, envelope e nonce permanecem iguais e somente o state passa para applied. Main contém contato unsubscribed, época current0, uma auditoria revoke, job suppressed, uma supressão e um marcador de aplicação. O child confirma primeira drenagem1 e segunda0.

A primeira execução independente esperou consent0 no campo legado de contacts; isso era uma suposição incorreta do teste. O código existente mantém consent1 como evidência legada e registra revogação por status, época e auditoria. A asserção foi corrigida para validar essas representações explícitas, sem alterar produção. Log inicial preservado em `/tmp/posta-qa-crash-replay-independent.log`.

## ACK e envio

No writer, o child verifica ackfalse e httpStatus503 recebidos no canal. No replay, verifica cleanfalse e httpAcknowledgementPermittedfalse da primeira drenagem. O runner de recovery mantém esses flags falsos também no status/resultado. Nenhum servidor HTTP foi iniciado:503 é um campo do protocolo IPC, não uma resposta externa observada.

`send:false` no JSON final é uma declaração literal da fixture, não medição de chamada a provedor. Este cenário não configura nem chama um sender; executa replay SQLite, com rede do container desativada. Portanto houve zero envio neste ensaio, sem alegar prova de isolamento ou autorização do runtime produtivo.

## Limites

O SIGKILL acontece **depois** do commit e confirmação sintéticos. Não cobre interrupção durante commit/confirm, perda de resposta nesse intervalo, falha física de disco ou recuperação de autoridade externa. Main é criado depois do crash: a prova de persistência/crash é do spool e da autoridade SQLite local, não de um main operacional preexistente. Sua autoridade de main é um objeto em memória inicializado no replay; chaves, genesis, locks e attestations são de teste. O main usa schema reduzido próprio, sem catálogo operacional completo ou loader V3. Não cobre SNS replay após crash, TLS, systemd, barreira global/fence real, witness, IAM/AWS, seleção de geração, ACK ou produção. Não conclui AC da Story0.2 nem AC9.

## Evidências e comando

- Original: `/tmp/posta-qa-crash-replay-original.log`.
- QA final: `/tmp/posta-qa-crash-replay-independent-final.log`.
- Comando, para cada runner: `docker run --rm --network none --pids-limit 32 --user 1000:1000 -v /Users/pedroaugusto/Documents/Pedro/Emails:/workspace:ro -w /workspace node:22.23.5-bookworm python3 tests/linux/<runner>.py`.
- Runners: `run-ingress-spool-crash-replay.py` e `run-qa-ingress-spool-crash-replay.py`.

Nenhuma ação anteriormente bloqueada por revisão automática foi repetida ou adaptada. Nenhuma suíte geral ou benchmark duplicado. File List QA: runner independente, este relatório, `docs/qa/ingress-crash-replay-independent-20261203-hashes.json`, bloco próprio da Story0.2.
