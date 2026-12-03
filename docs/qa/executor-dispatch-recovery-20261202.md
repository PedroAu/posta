# QA dirigido — executor, dispatcher e recuperação V2 — 02/12/2026

> Registro histórico deste incremento. A [validação seguinte](v2-supervised-channel-package-20261202.md)
> substitui o spool sintético pelo banco principal real e corrige um simulador que
> ignorava condições DynamoDB e uma versão de gênese fixa incorreta. As contagens
> e hashes abaixo pertencem aos bytes anteriores; não provam recusa condicional
> de restauração antiga ou prontidão da composição atual.

## Escopo

Revisão independente dos bytes locais do dispatcher autenticado e da fronteira
de recuperação. O escopo cobre o ledger write-ahead, transições
`PREPARED`/`UNCERTAIN`/`RESOLVED`, observações após resposta perdida,
reinício a frio, adoção de operação descoberta e a integração sintética do
dispatcher Python com o transporte Node V2 sobre mTLS localhost.

Esta evidência não comprova bootstrap do host, instalação systemd, contenção
real de processos antigos, AWS, API Gateway implantado, banco operacional ou
autorização de envio.

## QA dirigido do dispatcher

Comando executado:

```text
python3 -m unittest tests/posta_authority_v2_dispatch_openat_test.py
```

Resultado: **18/18 testes passaram**, `exit 0`.

Os casos relevantes incluem:

- write-ahead antes do processo filho;
- timeout e resposta perdida com latch `UNCERTAIN`;
- reabertura a frio sem redispatch;
- leitura interrompida que exige nova observação do mesmo alvo;
- leitura de outro `observeHead` que não resolve uma leitura interrompida;
- `observeHead/UNCERTAIN` bloqueando nova reserva e barreira, mas permitindo
  recuperação somente da operação exata já observada;
- reserva, observação, confirmação e barreira de recuperação;
- adoção de uma operação descoberta apenas após `discoverPrepared` e
  observação correspondente;
- recusa de adoção para uma operação já pertencente ao ledger local;
- provisionamento explícito de um ledger novo;
- gates operacionais permanecendo falsos.

## Integração Linux isolada

Foi executado um fixture sintético em `node:24-bookworm`, com o binário
`Node v22.23.5` copiado de `node:22.23.5-bookworm-slim`, `--network none`,
processo não-root UID/GID 1000 e FDs fixos 23–28. O servidor local usou
HTTPS com mTLS e o runtime V2 com cliente DynamoDB/CAS sintético.

Resultado observado na revalidação final:

```text
PASS: mTLS dispatcher completed reserve-observe-confirm-observe over V2 CAS
PASS: executor committed locally before confirm and lost the post-CAS response
PASS: reconcileCommitted observed CONFIRMED without redispatching confirm
PASS: pre-dispatch confirm loss recovered with exactly one confirm dispatch
PASS: nonroot uid=1000, fixed FDs 23..28, network isolated by caller
```

Também foram executados os testes Node dirigidos em Node 22.23.5:

```text
52 tests, 52 passed, 0 failed, 0 skipped
```

O container foi criado com `--rm`, `--network none` e `/tmp` em tmpfs
executável. Os mounts de código foram somente leitura (`server/`, `scripts/`,
`tests/`, `node_modules/` e `package.json`). O diretório temporário usado na
revalidação final foi `/tmp/posta-v2-final-qa.5TyBbz` e foi removido após a
execução. O registro estruturado está em
[`executor-dispatch-recovery-20261202-final.json`](executor-dispatch-recovery-20261202-final.json).

Hashes registrados dos bytes reconstituídos:

| Artefato | SHA-256 |
|---|---|
| bundle de transporte V2 | `c2d68483279e1033c05d4f9a8599c5d74ba3c7df9d6f0d88346c288aa1449451` |
| Node 22.23.5 | `bb71f797d1b3d156d012c59b152c413cf7d4940156cafcde28f1731201ceaf1c` |

## Decisão arquitetural — `head UNCERTAIN`

O parecer fechou que `RESPONSE_RECEIVED/UNCERTAIN` em `observeHead` deve
bloquear trabalho novo, incluindo `reserve` e barreira de recuperação. A
confirmação ou cancelamento da operação exata já observada pode continuar,
porque um head antigo pode divergir legitimamente enquanto a operação remota
permanece `PREPARED`. A suíte agora comprova ambos os lados dessa regra.

## Veredito

**PASS no escopo local dirigido, com a decisão de `head UNCERTAIN` validada.** Não há
base nesta rodada para afirmar prontidão de produção ou liberação de envio.

## Bootstrap V2 separado e limite do ensaio

O bootstrap V2 foi separado em `operational-v2-mediator-lambda-bootstrap.mjs`. Exige handover verificado, timeout válido e observações assinadas das duas testemunhas antes de instanciar o runtime. O handler legado não seleciona essa factory nem recebe permissões novas. A primeira composição contaminou o ZIP fechado com `DynamoDBClient`; três testes Python detectaram o erro. A separação corrigiu o problema, com 5/5 testes do pacote e 8/8 do preflight de implantação aprovados pelo executor da correção.

O orquestrador executou os dois testes novos do bootstrap em Linux/Node 22.23.5: **2/2**, sem rede, usuário 1000 e filesystem/fontes somente leitura. A fixture usa testemunhas assinadas sintéticas e não chama AWS. Essa prova inicializa/fecha a factory e rejeita handover/deadline inválidos; não instala uma Lambda nem implementa a seleção pelo empacotador.

A integração do executor usa um SQLite de spool sintético com a identidade `main` da fixture da autoridade. A mutação do nonce e o journal são reais, mas o snapshot local é calculado independentemente e o DynamoDB é simulado. Portanto, a prova não cobre a separação operacional entre stores main/spool, sua composição produtiva ou contenção externa. Não basta trocar nomes de stores: os bindings, journals e controles próprios precisam ser integrados e validados.

## Gates gerais desta rodada

**Arquivos finais aprovados:** Node 1.674 testes (1.656 PASS, 18 skips), Python 406 testes (402 PASS, quatro skips), lint (quatro informações preexistentes), typecheck e build; zero falhas. A suíte geral usou Node 25.8.1 no host, fora de `engines`; as provas Linux/Node 22.23.5 estão separadas acima. Os logs temporários têm prefixo `/tmp/posta-executor-v2-final-` e sufixo `-20261202.log`.

## Bytes finais deste incremento

| Arquivo | SHA-256 |
| --- | --- |
| `scripts/posta-authority-v2-dispatch-openat.py` | `8732eda69554ea4e1d68b2d16bf2ba5df181294fabf06a1ada2c4cbeb855a3c8` |
| `tests/posta_authority_v2_dispatch_openat_test.py` | `e32dcc15d158a1a769a5fcef16c9df809a4cb75a85378f41391de814c4d33390` |
| `tests/helpers/operational-v2-executor-dispatch-fixture.mjs` | `7b3cb55aef089e5140b5fc77c52e8cae7c863dca6af1290119febeb3561ec7ea` |
| `tests/linux/run-authority-v2-dispatch-transport-fixture.py` | `e43332797c593c614e30cab7242fe4018bf1e9be91a8e37bfbc78b5b247c2a10` |
| `server/intake/operational-mediator-lambda-bootstrap.mjs` | `f51a111e1a99f706205ba5634c61da5a89163b08cc4e34dc5a3addf62479ac94` |
| `server/intake/operational-v2-mediator-lambda-bootstrap.mjs` | `ffdbdb5041a79c4a5453f04b14f1a971c5d035e4b73ba805275c4e59231233c1` |
| `tests/operational-v2-mediator-lambda-bootstrap.test.mjs` | `57b7b588f247ef4e79345329c49ff59ecd955011e8f71f618c1768be84d574ed` |
| `tests/helpers/operational-v2-authority-fixture.mjs` | `3bdcda6f2f58105ff9e1130b81d82164c2db630a84a877ffd93f4bfc5e0bf29a` |
