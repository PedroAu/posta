# Story 0.2.1 — próximo corte do launcher e handoff V5 reais

**Decisão @architect, 04/12/2026.** Base integrada `54de408`. **GO para implementar uma variante V5 apenas em fixture Linux privada, em duas fronteiras verificáveis; BLOCK para selecionar release/runtime V5, responder `mode(runtime)`, aceitar AC1–6 ou operar ingresso/envio.** Esta nota detalha a ordem do [primeiro gate de composição](spool-v5-first-real-composition-gate-20261204.md) e da [emenda de posse FD29/30](spool-v5-channel-ownership-amendment-20261204.md); não altera os contratos V4 selecionados.

## O que o código selecionado permite hoje

| Componente | Estado observado e implicação |
| --- | --- |
| `posta-supervisor-operational-v2.py::load_runtime` | Captura a cadeia V2 e cria `RoleProfileV2` com versões até 8, sem pair, monitor ou policy 9 V5. Não pode iniciar o par V5 apenas adicionando um `acquire` ao launcher. |
| `posta_intake_coordinator_openat.py::main/_exec_contract_impl` | Abre a seleção/release V1 e executa Node com slots até FD25 e opcionais 32/33. Não chama `acquire_spool_closed_pair`, não abre pin spool FD31 e não instala A29/A30/B29/B30. O arquivo faz parte da release pinada V4; editar sua fonte selecionada ou reaproveitar seu manifesto não cria uma variante V5 autenticada. |
| `SupervisorSpoolClosedPair` | Já cria quatro pontas originais, exige policy 9, valida `acquire → offer → ack → accepted` e fecha o bootstrap antes de liberar o launcher. Seu `_owner()` chama um método `launcher_process_population` por atributo; não autentica por si a instância de `AuthenticatedStartingOwner`. A fixture de transporte substitui `_owner` por lambda e o verificador de topologia por callback: ela prova o wire, não a seleção real. |
| `AuthenticatedStartingOwner` | Faz rechecagens de seleção, unit, `InvocationID`, singleton launcher e `verify_starting_process`, mas não tem call site selecionado nem fornece `verify_bootstrap_topology`/`verified_spool_peers`. |
| `take_supervisor_channels` e `SpoolClosedPeerMonitor.from_original_pair` | O handoff one-shot e o fallback de fechamento dos A existem. O primeiro exige `verify_bootstrap_topology(self) is True`; o monitor exige peers reais repinados e geração. Nenhum produtor concreto selecionado fornece essas provas. |
| Fixture de fonte com pin `cced68…` | Importa os bytes do launcher em um filho cooperativo, com `launcherMainInvoked:false` e `candidateV5:false`; não chama `main`, não seleciona manifest de release nem executa os cinco processos. |

## Primeiro incremento: bootstrap do launcher real até `accepted`

Criar **variante V5 de fixture**, com entrypoint, policy 9, manifesto, launcher, peer adapter, helpers, unit e seleção próprios, todos pinados antes de executar qualquer fonte. Usar systemd privado e bancos sintéticos, sem instalar no host. A seleção deve vir de uma raiz de confiança da fixture independente do staging; o digest literal da fixture de grafo atual não é seleção de release. Preservar a release V4 e seus hashes.

O supervisor da fixture captura essa cadeia, constrói um profile V5 específico e vincula o `AuthenticatedStartingOwner` à instância **original** do par antes de aceitar o `acquire`. O vínculo deve conferir tipo/identidade do selo, release, geração, owner e instância selecionada; um objeto duck-typed com `launcher_process_population` não basta. O loop único do supervisor cria `SupervisorSpoolClosedPair`, chama `poll` e conserva seus quatro sockets originais. A variante pinada do launcher executa o mesmo fluxo de validação de release, sessão FD6 em fase launcher e rechecagem de Python/unit/source; antes de qualquer fork, confirma FD29, FD30 e FD31 livres e chama o adapter pinado `acquire_spool_closed_pair(base)`. Só depois de validar `accepted` e EOF do bootstrap pode começar o fork. Falha ou timeout em acquire/offer/ack/accepted fecha os quatro descritores recebidos, o pair original e a geração; não há segunda aquisição.

Este primeiro incremento pode terminar **fechado logo após o `accepted`**, com fechamento de todos os FDs e sem `take_supervisor_channels`, se ainda não houver produtor estrutural. Isso prova o call site do launcher real na variante selecionada de fixture e a ordem do wire; não prova cinco processos, handoff ou runtime. Não usar `/bin/sleep`, módulo importado ou `_owner`/`verify_bootstrap_topology` substituídos por lambda como positivo desse gate.

## Segundo incremento: cinco processos, verificação e posse contínua dos A

Depois do `accepted`, o launcher conserva quatro temporários >=64/CLOEXEC na ordem **A29,B29,A30,B30**. Ele inicia os dois helpers V5 pinados como filhos do launcher, com B29 em FD29 do `spoolAuthority` (`[0,1,2,29,34,35]`) e B30 em FD30 do `spoolWitness` (`[0,1,2,30,36,37]`), além dos dois helpers já selecionados; instala A29/A30 passivos nos slots Node 29/30 e o pin regular spool no FD31. Helpers main, receiver e worker não herdam pontas spool ou FD31. O launcher fecha originais, temporários e pontas cruzadas antes do exec. O Node não lê, escreve, fecha ou monitora os A. A origem dos quatro endpoints continua sendo o receipt do pair original, não um dicionário reconstruído.

Um verificador V5 **estrutural** separado do monitor deve capturar cinco PIDs exatos do cgroup, PID/startTick/PPID/UID/GID/`InvocationID`/source/argv e **todos** os FDs/fdinfo dos cinco processos, mais os holders no supervisor, em fases antes/depois do fechamento dos B. Deve comparar os endpoints por dev/ino e origem do receipt, rejeitar aliases, processo extra, FD extra e watch epoll com `sdev/ino` divergente. Papel/contagem dos FDs internos Node precisa de policy revisada para uma combinação normal concreta; o coletor existente é diagnóstico e não pode aprender a policy do primeiro snapshot. `verify_bootstrap_topology` só pode retornar `True` após essas rechecagens, sem depender de monitor/FD6/runtime.

O **mesmo chamador** que detém o pair original usa `SpoolClosedPeerMonitor.from_original_pair(profile=..., pair=..., generation=..., stop=...)` dentro do bloco de contenção da geração. Essa factory chama `take_supervisor_channels`, fecha B no supervisor, verifica de novo e passa os A originais ao monitor; qualquer exceção entre take e construção fecha ambos A e o pair. Não há estado observável em que A fique sem dono. O pair não faz I/O após handoff. O monitor repina `verified_spool_peers()` e executa os dois probes pós-exec serialmente, com nonce novo, credenciais dos helpers e checagem idle/byte tardio. Ainda assim **não** responder `mode(runtime)` neste corte; essa resposta exige policy de fase, FD6 e scope spool revisados separadamente.

## Testes e bloqueios de aceite

- Positivo de fixture privada: launcher Python pinado chama o adapter uma vez, `accepted` vem do pair original, bootstrap fecha antes do primeiro fork, quatro FDs recebidos têm a ordem/identidade do receipt, e a primeira fronteira fecha tudo sem efeito externo.
- Negativos de bootstrap: peer/PID/startTick/`InvocationID`/seleção divergentes; 3/5 direitos, direito cruzado ou extra, credencial ausente/extra, ACK ou `accepted` perdido, duplicado ou atrasado, segundo `acquire`, fork antes de `accepted`. Todos bloqueiam e fecham a geração sem replay.
- Antes de qualquer handoff: os quatro helpers/Node reais do perfil pinado, cinco PIDs exatos, FD29/30/31, holder por endpoint e todos os FDs devem ser observados sem exceção. Falha no inventário, B retido no supervisor, extra/alias/FD interno desconhecido ou epoll ambíguo bloqueia; não passar um subconjunto de PIDs ao verificador V2.
- Na fronteira de handoff: injetar erro antes e depois de `take_supervisor_channels`, durante fechamento dos B e na construção do monitor; demonstrar zero A órfão e zero segunda transferência. Probe de helper errado, byte tardio, EOF/HUP/ERR ou morte de processo revoga sem grant. Regressão V4 permanece byte-idêntica.

**Dependência decisiva:** o profile/loader V5 e o produtor concreto de `verify_bootstrap_topology` ainda não existem. Logo, adicionar agora uma chamada isolada ao launcher V4 não produz um positivo legítimo do handoff. O primeiro incremento acima é o menor positivo de **bootstrap real**; o segundo é o menor positivo de **handoff contínuo**. A seleção de runtime, grants, ACK/2xx, `DeleteMessage`, AWS/SES e envio seguem bloqueados por Stories e gates próprios.

## Gate desta decisão documental

`git diff --check`, `npm run lint` (seis infos preexistentes), `npm run typecheck` e `npm run build` passaram. `npm test` passou com 2.356 testes, 2.210 aprovados, 146 ignorados e zero falhas. A suíte Python não foi repetida: nenhum código Python foi alterado. Nenhuma fixture de cinco processos foi executada neste parecer; os testes gerais validam apenas a base da worktree e a integridade documental.

## File List

- `docs/architecture/spool-v5-real-launcher-handoff-next-cut-20261204.md`
- `docs/stories/0.2.1.story.md`
