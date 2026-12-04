# Story 0.2.1 — prova de pares, inventário FD e fases V5

Decisão @architect de 04/12/2026 após leitura do WIP `e447ec9`, [Story0.2.1](../stories/0.2.1.story.md) e [emenda de posse única](spool-v5-channel-ownership-amendment-20261204.md). **GO para implementar componentes e fixture diagnóstica; BLOCK para selecionar perfil V5 e para aceitar AC2/AC5.** O inventário de Node real e seu contrato exato ainda não existem. Nenhuma alteração V2/V4, grant spool, AWS ou envio.

## 1. Associação dos endpoints e prova de posse

O objeto `SupervisorSpoolClosedPair` atual cria os pares corretamente em `_offer`, mas `verify_bootstrap_topology(owner,identities,generation)` recebe só valores. Quatro inodes distintos e credenciais do criador não comprovam quais endpoints foram produzidos pela mesma chamada socketpair. A associação deve vir do **evento de criação confiável**, não de dedução posterior sobre números.

No local das duas chamadas reais e pinadas a `socket.socketpair`, emitir um receipt interno original, pertencente à instância de pair selecionada pelo supervisor. Registrar os pares ordenados `(A29,B29)` e `(A30,B30)` com os próprios objetos socket ainda vivos, filenos e identidades, owner completo, geração, seleção e fase. O receipt não é JSON, tupla reconstituível ou factory de dicionário externo. O verificador é construído com a instância original selecionada, verifica que ela é a mesma registrada no profile e resolve a prova nesse registro privado; não aceita um callback/boolean do Node. Uma função interna pode retornar True após essa resolução, mas True sozinho não é capacidade transferível.

Antes da transferência ao monitor, conferir que cada objeto vivo corresponde ao endpoint original, ainda AF_UNIX/SOCK_STREAM/nonblock/SO_PASSCRED, que o receipt não foi consumido e que owner/seleção continuam iguais. A associação é conservada por duplicação/SCM_RIGHTS do endpoint conectado: não se reabre socket por pathname ou `/proc`, nem se admite reconexão como equivalente. Não acrescentar NETLINK, ptrace, pidfd_getfd, privilégio ou protocolo de autoridade para substituir essa cadeia de origem.

`verify_bootstrap_topology` é **estrutural** e trabalha com dois estados internos distintos, determinados pela própria instância pair, não por fase fornecida pelo Node:

| Ponta | Antes de fechar B no supervisor | Depois de fechar B no supervisor |
| --- | --- | --- |
| A29 | Supervisor:1, Node FD29:1 | Igual |
| B29 | Supervisor:1, spoolAuthority FD29:1 | Só spoolAuthority FD29:1 |
| A30 | Supervisor:1, Node FD30:1 | Igual |
| B30 | Supervisor:1, spoolWitness FD30:1 | Só spoolWitness FD30:1 |

Enumerar **todos** os descritores de cada processo selecionado, não só os quatro slots: nenhuma cópia dos quatro endpoints em outro FD, helper main, receiver/worker ou filho extra é permitida. Comparar população exata do cgroup, PID/startTick/PPID/UID/GID/argv/source/exe/InvocationID e slots antes/depois da leitura. Incerteza ou inventário incompleto bloqueia. No supervisor, verificar também todas as próprias cópias para provar que os temporários/oferta não ficaram abertos. Preservar A29/A30 vivos durante o fechamento de B e revalidar os holders B nos helpers; identidade numérica isolada sem essas referências/proveniência não é aceita.

Após ambos B fechados e segundo inventário válido, fazer handoff **one-shot** dos próprios A29/A30 ao monitor original selecionado. O monitor deve resolver o receipt de transferência e os objetos exatos, não aceitar qualquer dict de sockets com dois inodes distintos como origem suficiente. Pair não continua I/O nem pode transferir novamente; monitor torna-se único leitor/escritor. O registro conserva os vínculos para rechecagem estrutural futura, mas a capacidade de transferência foi consumida.

**Associação viva completa:** os dois probes pós-exec usam seus próprios A, role e nonce fresco, e exigem SCM_CREDENTIALS do helper concreto pinado. A resposta chega somente pelo canal criado e mantido; swap A/B/role, socket estrangeiro com mesmo criador e resposta do outro helper devem falhar. Só depois dessa prova mais o inventário sem B no supervisor há `mode runtime`. A inspeção antes do probe comprova origem/posicionamento, não vitalidade do peer. SO_PEERCRED sozinho nunca autentica o filho.

Limite: inventário da geração e código pinado impedem herança/transferências dentro desse domínio. Não prova ausência global de cópia clandestina em qualquer processo root do host. Não alegar proteção contra um root arbitrário que transfira descritores ou substitua o verificador. Isso não relaxa a exigência de contenção/seleção íntegra já existente.

## 2. FDs Node e SQLite: igualdade de inventário sem aprendizagem automática

A lista herdada no instante imediatamente anterior ao exec é finita e já derivável: `{0,1,2,3,4,5,6,19,20,21,22,23,24,25,29,30,31}` mais opcionais autorizados pela seleção. Helpers conservam seus conjuntos exatos. Isso **não** é o inventário pós-exec: libuv/worker/SQLite podem abrir descritores internos. O ensaio `run-spool-fd-map-candidate.py` usa processos sintéticos e não fixa esses recursos do runtime Node selecionado. Nenhum número ou contagem é inventado nesta decisão.

Contrato do futuro verificador: cada FD observado deve ser consumido exatamente uma vez por um papel herdado OU por um papel interno da policy pinada daquela combinação de runtime/arquitetura/modo/opcionais/fase. Exigir igualdade do multiconjunto de papéis e cardinalidades, sem `expected_fds <= observed_fds`, `remaining_are_anon_inode`, `fd>=N permitido` ou aprendizagem a partir do primeiro processo visto. O papel interno pode admitir número dinâmico quando a alocação variar; isso não admite quantidade, classe, flags ou relação dinâmica não declaradas. Não reservar globalmente 10–18/26–28/34–37 por suposição: slots locais dos helpers não conferem função aos mesmos números no Node; o teste de FD28 livre no handoff não proíbe implicitamente alocação interna legítima após exec.

Categorias a inventariar e decidir **somente se observadas e explicadas pelo runtime pinado**:

- Sockets: nenhum extra genérico; cada um deve ser endpoint já emitido por seu broker/receipt ou serviço selecionado, com papel e multiplicidade exatos. Qualquer socket desconhecido bloqueia.
- Arquivos regulares/duplicatas SQLite: só DBs já autenticados por FD3/4 e sidecars dos dois paths fixos de store, com owner/mode/nlink/dev/ino/mount/flags/cadeia conferidos. Quantidade exata por papel/fase deve vir do ensaio e da implementação; não supor uma cópia por DB. Tamanho/timestamp mutável do WAL não é pin de identidade. Symlink, arquivo deleted/desvinculado ou inode novo não é aceito só porque o basename termina em `-wal`/`-shm`. Mudança legítima de sidecar exige fase autorizada e revalidação da origem, não refresh automático do pin.
- Pipes: quantidade e relações read/write exatas; identidade de pipe, flags e holders da geração; zero ponta em papel externo/inesperado.
- Eventfd/epoll/outros anon_inode: tipo e flags exatos, cardinalidade fixada, metadados específicos disponíveis em fdinfo e relações de watch com descritores aprovados. `st_ino` genérico de anon_inode e o nome textual não provam identidade individual. Se a identidade/ciclo necessário não for distinguível com as observações permitidas, documentar limite e bloquear esse perfil; não prometer detecção de ABA só por duas fotografias iguais.
- `/dev/null` ou outros character devices: só se o runtime exigir, identidade do dispositivo/flags e contagem exatas; nenhuma permissão genérica para dispositivos.
- FD de diretório/pin/fonte temporário: deve desaparecer antes do checkpoint runtime, salvo papel explicitamente pinado. Não aceitar diretório arbitrário como recurso interno Node.

A policy de fase é finita: `preexec`, `node-initialized`, `main-spool-open`, `runtime-normal`, `runtime-recovery`, fronteiras das operações suportadas e `teardown`. Não abrir todas as combinações possíveis: primeira fixture seleciona **uma** combinação normal concreta, runtime/hash fixos e suas opções reais; recovery/outros opcionais continuam indisponíveis até suas próprias entradas e testes. Em estado intermediário sem inventário estável, não emitir mode/grant/permit/resposta positiva. Rechecagens devem manter owner/generation/seleção e todos os papéis; uma indicação de readiness do Node apenas solicita observação, não autentica a fotografia.

**Menor próximo recorte para fechar a lacuna:** fixture Linux isolada, mesma seleção Node/libuv/bundle/argv da candidata e bases SQLite **sintéticas**, sem backend/grant, captura feita pelo supervisor de `/proc/<pid>/fd`/`fdinfo` e metadados de processos nas fases acima. Usar barriers determinísticas para capturar antes/depois de abertura SQLite e operações, sem PII/env/credenciais. Repetir cold start, recovery quando incluído e falhas; classificar cada linha por recurso esperado do fonte/runtime. Resultado é evidência diagnóstica para @architect/@qa, jamais allowlist autogerada. Congelar tabela de papéis/contagens/predicados em arquivo fonte/policy versionado, testar FD extra por classe, duplicação, troca de inode, sidecar e sockets cruzados; só então habilitar o matcher integral. Até lá, o verifier concreto falta e a composição V5 permanece não selecionável.

## 3. Máquina estrutural de startup e correção de ACK

Há uma corrida no WIP: `acquire_spool_closed_pair()` envia ACK e retorna, permitindo fork/exec; `SupervisorSpoolClosedPair.poll()` ainda chama `_check_owner()` que exige Python launcher. Exec antecipado legítimo pode causar falha dependente do escalonamento. A máquina abaixo fecha a fronteira sem permitir um conjunto genérico de processos.

Emenda ao bootstrap, apenas neste perfil: após validar o ACK ainda em launcher sozinho, servidor envia frame final `{"op":"accepted","protocol":"POSTA_SPOOL_CLOSED_PAIR_V1","requestId":"<mesmo hex32>"}` ASCII canônico/newline, limite4096, **uma SCM_CREDENTIALS do supervisor e zero SCM_RIGHTS**. Launcher espera e valida frame/peer/owner/seleção dentro do deadline antes de fechar o bootstrap e iniciar qualquer fork. `accepted` confirma apenas término da entrega; nunca é mode/runtime/scope/grant. Perda/timeout ou frame errado fecha a geração, sem reacquire. Servidor muda para `transferred` antes de enviar accepted e não volta a exigir Python launcher em polling posterior; mantém PID/startTick/InvocationID/seleção. V4/FD6 não aprendem esse frame.

Sequência de estados internos do supervisor:

1. `launcher-authenticated`: MainPID único e fonte/argv/exe pinados, mesma sessão FD6 launcher, sem grants. Acquire/offer/ACK/accepted ocorrem aqui. Inspecionar cgroup real; não passar artificialmente `(pid,)` para esconder filhos existentes.
2. `transferred/forking`: após accepted, launcher instala slots e lança os quatro helpers. Validar cada papel presente integralmente com bijeção, origem e fase do fonte. Os papéis ainda não lançados podem faltar **só nesta fase sem autoridade**. Não filtrar PIDs desconhecidos para chamar V2; filho extra/incompatível falha. Transições momentâneas fork→exec devem ser tratadas por rendezvous/timeout de startup do launcher pinado, nunca admitidas como runtime. Helpers já em seu exec aguardam probes; não dependem de runtime mode.
3. `node-structural`: mesmo PID/startTick do owner agora executa Node exato; cgroup tem exatamente cinco PIDs. Verificar full FD role inventory (quando definido), hashes, opcionais, pin31, FD3/4 e posições de quatro endpoints. Esta função não chama monitor, operation_scope_spool_material ou `_check` FD6: não há ciclo.
4. `channels-transferred`: receipt original, inventário antes closeB, closeB e inventário depois; consumir handoff para monitor. Falha em qualquer etapa contém a geração; não reassocia socket.
5. `probing`: monitor sequencial envia probes novos nos dois pares, repina processos/FDs antes/depois e trata bytes idle com prioridade. `verified_spool_peers()` é somente estrutural, independe de `assert_idle()`. O método usado por `_check` FD6 compõe verificação estrutural + monitor idle, nunca o inverso recursivo.
6. `runtime`: ambos idle, root/owner/FDs repinados; responder mode(runtime), depois aplicar regras FD6/V5 fechadas. Todos os begins spool recusados. Manter monitor antes/depois das decisões/respostas e contenção existente.

Para não depender de uma corrida adicional Node/probes, uma solicitação canônica `mode(runtime)` pode ficar **pendente sem resposta** durante startup dentro do orçamento de startup selecionado. Somente um frame pendente; não mudar `mode_phase` antes de concluir o estado6. Begin, segundo frame, EOF, versão errada ou deadline expirado fecham a sessão. Alternativamente o launcher/runtime pode usar rendezvous explícito já autenticado; não presumir que um sleep faça os probes terminarem. O orçamento deve comportar as fases/probes com seus limites existentes e ser documentado no candidato; não esperar indefinidamente nem reduzir verificações por timeout.

## Contraprovas e conclusão

- Reordenar as quatro pontas na oferta; substituir par por socket do mesmo criador; passar receipt reconstituído/de outra geração; duplicar holder; manter B no supervisor; troca durante closeB; reusar handoff: nenhum runtime.
- Probes reais após closeB autenticam helper certo; Node/outrohelper não pode responder; idle tardio tem prioridade sobre FD6 pronto. Não chamar resultado de mock `verify_bootstrap_topology=True` de prova.
- Intercalar execução para launcher tentar fork/exec imediatamente após ACK: ele permanece bloqueado até accepted; fechar servidor antes/depois accepted, enviar accepted duplicado/ancillarydireitos, perder resposta; zero reaquisição/grant.
- Cgroup transitório conhecido e exec correto chegam aos cinco processos; PID extra ou subconjunto fabricado falham. Mode(runtime) antecipado não recebe sucesso antes de inventário/probes; late byte/fence/timeout durante espera revoga.
- FD extra de cada classe, alias endpoint em slot extra, DB/sidecar trocado, flag alterada, variante Node/opcionais desconhecida e metadata fdinfo insuficiente: bloqueio, não ampliação automática da policy.

Esta entrega é documental e por leitura: `git diff --check`, sem executar Linux, testes pesados, base real, AWS ou envio. O mecanismo de proveniência/serialização é implementável; a igualdade de inventário Node real permanece pendente e bloqueia seleção. @dev pode concluir receipt/accepted/monitor e a fixture diagnóstica sem criar um verifier permissivo. @qa/@po devem revisar esta extensão antes de qualquer promoção de Ready/seleção; evidência de V4 não promove V5.
