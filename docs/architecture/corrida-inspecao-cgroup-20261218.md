# Corrida na inspeção de cgroup do supervisor (2026-12-18)

@architect (Aria), HEAD 4a64aef. Evidência: 10 execuções da composição policy 9 `--ingress-proof-sealed`, com 5 falhas.

## 1. Causa raiz: confirmada

- `service_identity` executa `systemctl show` com `subprocess.run` (`scripts/posta-witness-egress-dialer.py:276-312`).
- Isso acontece uma vez por conexão, no pin (`:316-331`, a partir de `:497`), e **a cada 1 s** durante o relay (`:334-340`, `:399-403`). Uma sessão dura até 35 s (`:58`).
- O filho herda o cgroup `system-posta.slice/posta-witness-egress-main.service` (o mesmo vale para dlq).
- O supervisor exige que o cgroup tenha exatamente `{MainPID}` (`scripts/posta_supervisor_role_profile_v2.py:660`, que é a linha 609 em 02aa7f9) e relê `cgroup.procs` depois de cada papel (`scripts/posta-supervisor-bootstrap.py:1207-1208`).
- Há duas formas de falha:
  - Se o filho já aparece no snapshot, a falha cai em `:660`. É o caso de A1: `role verification failed unit=posta-witness-egress-main.service lines=[1011,479,609,161]`.
  - Se o filho nasce ou morre durante a janela, a falha cai em `:1208` (as outras 4). Essa janela é longa, o que explica a proporção 4:1.
- Todas as falhas ocorrem cerca de 200 ms depois de `intake-coordinator phase=node processes=3`, quando o tráfego de witness começa.
- Nenhum outro executável das `UNITS` (`role_profile_v2.py:42-47`) cria processos.
- Limitação: `:1208` não registra a unit. Recomendo acrescentar unit e contagem a esse log.

## 2. Produção (policy 6): exposta, risco latente

- A policy 6 usa o mesmo `RoleProfileV2` (`scripts/posta-supervisor-operational-v2.py:471-478`), com egress main/dlq em `UNITS` (`role_profile_v2.py:251`). A inspeção é a mesma, num laço de ~1 s, e o dialer também (`infra/aws/candidates/paired/posta-witness-egress-main.service:18`).
- Qualquer sessão de witness pode cruzar uma inspeção.
- Consequência: o supervisor sai, o BindsTo dá SIGKILL na geração e a reconciliação registra "generation remains closed" (`bootstrap.py:1589-1592`). O comportamento é fail-closed, mas exige reconciliação manual.
- Se a produção roda limpa hoje, o caminho de witness provavelmente está ocioso lá.
- **[PEDRO/@devops]** Procurar `stage=role-inspection` e `unit=posta-witness-egress` no journal de produção e confirmar que o manifesto implantado é o da policy 6.

## 3. Correção sem tolerar processos desconhecidos

| Opção | Veredito |
|---|---|
| Retry no supervisor até repetir o resultado | Rejeitada: deixa escapar processos curtos e contradiz `bootstrap.py:1212` ("Never retry") |
| Congelar o cgroup | Rejeitada: um filho que já existe continua lá e o tráfego trava a cada ciclo |
| Resolver uma vez no início | Insuficiente: o dialer sobe antes do observador (`Before=`), e o primeiro pin ainda cria um filho no arranque |
| **Dialer sem criar processos** | **Escolhida** |

Patch mínimo, só em `service_identity`:

- **InvocationID:** ler o link `/run/systemd/units/invocation:posta-witness-observe.service` antes e depois da checagem e exigir que seja igual.
- **MainPID:** o `cgroup.procs` do observador deve ser exatamente `{pid}`. O supervisor já garante isso e o pidfd continua em uso.
- **cgroup, UID e GID:** via `/proc`, como já é feito hoje.
- **Restart e User:** já são fixados pelo supervisor (`role_profile_v2.py:586-597`).

Trade-off: sai a checagem redundante de ActiveState via D-Bus.

- **[PEDRO]** Aceitar essa troca.
- **[VERIFICAR]** Confirmar na fixture que o link é legível de dentro do sandbox.

`scripts/posta-authority-egress-dialer.py:229` tem o mesmo padrão e deve receber a mesma correção.

Endurecimento opcional: `TasksMax=1`, com a entrada correspondente em `SANDBOX`.

### Testes

1. **Unitário do dialer:** `/proc`, `/sys` e `/run` falsos, com `subprocess`, `fork` e `posix_spawn` configurados para lançar exceção. Casos negativos: 2 PIDs no cgroup, link ausente, malformado ou trocado, UID ou cgroup errados.
2. **Guarda AST:** os executáveis das `UNITS`, exceto o launcher do coordenador, não podem criar processos.
3. **Reprodução determinística:** `inspect_allowlisted_generation` com egress-main retornando `{pid}` e depois `{pid, filho}` deve continuar falhando em `:1208` e `:660`. Isso prova que a checagem não foi afrouxada.
4. **Linux:** o dialer com `TasksMax=1` hoje falha em `stage=pin`; depois da correção, N conexões devem passar. A composição vira regressão.

## 4. Bloqueia o primeiro envio?

**Sim, condicionalmente.** Se o primeiro envio passar pelo witness via egress com o supervisor ativo, existe chance real de SIGKILL no meio do envio, deixando a geração fechada e o estado no SES ambíguo. **[PEDRO]** Corrigir antes do envio ou confirmar que o caminho do primeiro envio não usa o egress de witness.
