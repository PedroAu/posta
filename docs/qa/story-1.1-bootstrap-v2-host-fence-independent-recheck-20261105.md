# Rechecagem independente — bootstrap V2 e guarda do host

- **Data:** 2026-11-05
- **Resultado:** PASS parcial para a perda observada da guarda do host nos cenários examinados; não é gate de operação.
- **Escopo:** SQLite temporário, Express em loopback, jobs e transporte sintéticos; sem AWS, envio externo ou dados operacionais.

## Evidência

Reexecutei independentemente a reprodução de dois jobs descrita no [parecer anterior](story-1.1-bootstrap-v2-host-fence-independent-20261105.md). A primeira chamada sintética invalidou a guarda do host enquanto a guarda de envio permanecia válida. O tick foi rejeitado e somente a primeira chamada ocorreu: `queueStatus=200`, `totalSends=1`, `sendsAfterHostLoss=0`.

`node --test tests/bootstrap-v2-core.test.mjs` passou **6/6, exit 0**. Além do worker com dois jobs, a suíte executou uma requisição HTTP de teste SES que perde a guarda durante a chamada sintética: resposta `503`, uma tentativa `prepared`, nenhuma `accepted` e lease HTTP preservado. Ela também exercita perda durante inicialização, rejeição de getter e fechamento com operação pendente.

O bootstrap agora verifica a guarda de host associada à geração original ao verificar a seção de envio, ao adquirir a guarda, imediatamente antes do adaptador e ao avaliar a autorização. Uma perda observada torna a instância permanentemente indisponível. Essa proteção é somente detecção: duas verificações não mantêm a exclusão durante o intervalo entre verificação e commit ou início de chamada. A primeira chamada já iniciada não é cancelada nem considerada não enviada. O verificador e a guarda são fakes de teste e pertencem à fronteira confiável; não comprovam isolamento de host, validade das credenciais, cancelamento remoto ou fencing. Bootstrap segue sem ligação ao entrypoint de produção.

## Hashes SHA-256

| Arquivo | SHA-256 |
| --- | --- |
| `server/bootstrap-v2-core.mjs` | `d4ffaade9e35cd439569d522d89a87d7b3ef8ac1c777fd6cd99e858572f48ae4` |
| `server/operation-runtime-v2.mjs` | `bfddb812f16d0ac153cc5498d1141c863ccfa5a6b2e9b6b0700249978774e1df` |
| `tests/bootstrap-v2-core.test.mjs` | `e40798680c36d90620d735ddf3936425861b9ada7fa116a4ad8efe281116de30` |
