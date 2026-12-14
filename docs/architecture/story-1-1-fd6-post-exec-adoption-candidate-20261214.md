# Story 1.1 — contrato candidato de adoção FD6 após `exec`

**Estado:** proposta arquitetural para revisão; somente fixture Linux. Não autoriza `hello`, grant, GET 0019, escrita, seleção produtiva ou envio. A [Story 1.1](../stories/1.1.story.md) permanece `InProgress`.

## Problema e fontes

O [par Node selecionado](../../scripts/posta-closed-e2-pair-openat-fixture.py) preserva o mesmo PID do launcher após `execve`, com FD4/9 dos originais E2, FD7 de domínio e FDs19–22 da release. O novo FD6 da fixture prova somente topologia. O [bridge de recibos](../../scripts/posta-receipt-binding-peer-fixture.py) usa FD6 para o supervisor, FD7 para o diretório de ativação, FD8 para bootstrap e FD9 para conclusão **no processo filho**; estes números não colidem com FD7/9 do Node. O bridge verifica parentagem e credenciais do Node, e o [supervisor](../../scripts/posta-receipt-supervisor-fd6-fixture.py) exige intenção, terminal, `flock` lease, CAS credenciado e peers vivos antes do `hello`.

O [lançador JS existente](../../scripts/main-receipt-binding-peer-fixture.mjs) cria o bridge com `spawn` e guarda peer/canal em `WeakMap`. A [ativação F1a](../../scripts/main-checkpoint-receipt-fixture-activation.mjs) guarda contextos, lease, prévias e permit em memória privada; a [sessão FD6](../../server/intake/operational-main-receipt-supervisor-fixture.mjs) só aceita esse peer marcado. `execve` destrói essas marcas. FD6, um arquivo de handoff ou um resultado do CAS **não** podem ser convertidos na marca antiga. O loader CLOSED da release selecionada não admite `node:child_process`, `node:net` ou acesso geral a `/proc`; este contrato não propõe liberá-los.

## Decisão arquitetural após a topologia FD6

**NO-GO para ligar diretamente o bridge F1a à release `CLOSED` atual.** `prepareCompoundReceiptActivationFixture` consome o contexto MAIN, adquire o lease e guarda prévia/permit em `WeakMap`; `activateReceiptFixture` grava intenção/terminal, muda o mesmo inode 0019 de `0444` para `0600`, abre `O_RDWR` e autentica o head em `query_only`. A [unidade CLOSED](../../tests/fixtures/systemd/posta-closed-e2-paired-coordinator.service) e seu launcher preservam originais `0444`/somente leitura, enquanto o loader impede SQLite e `child_process`. Os objetos privados do preparador e o CAS atrelado ao PID do lançador antigo não sobrevivem nem são transferíveis por JSON/FD. O commit local `7bae30e` prova FD6 vazio e separado do domínio; não prova uma ativação.

**Caminho direto candidato, sujeito a gate arquitetural e QA:** criar um perfil de *ativação selecionada* distinto do CLOSED. Nele, **um único launcher nativo no PID final** assume a custódia da descrição aberta do `flock` lease e dos inodes E2, produz a intenção/terminal conforme os bytes, MAC e ordem F1a e consome um permit de uso único local. Ele inicia bridge, supervisor e CAS como descendentes antes de `exec`; o CAS fixa a instância vencedora e os pidfds desses peers, que sobrevivem ao `exec` do pai. O bridge mantém seus FDs 3/6/7/8/9; o Node recebe FD4 destino, FD6 supervisor, FD7 domínio, FD9 origem, FDs19–22 release e um FD de handoff protegido. O [F1a JS](../../scripts/main-checkpoint-receipt-fixture-activation.mjs) permanece oráculo independente de bytes e de falhas, **não** produtor concorrente nem fonte de uma marca serializada. Portar ou extrair seu projetor canônico e o consumo do permit é uma mudança de API de fixture que exige vetores cruzados exatos antes de substituir o fluxo atual.

Antes do `exec`, o launcher deve encerrar todo FD gravável do MAIN e demonstrar uma barreira do sistema operacional que impeça o Node de reabrir o caminho para escrita, apesar do modo `0600` exigido pelo terminal F1a. **Landlock é a hipótese escolhida para o focal, ainda não uma barreira aceita.** Copiar o banco para outro inode ou voltar a `0444` invalidaria os pins/terminal e não é atalho aceitável.

### Hipótese Landlock e prova necessária

A [documentação oficial do kernel](https://docs.kernel.org/userspace-api/landlock.html) descreve `LANDLOCK_ACCESS_FS_WRITE_FILE` como recusa de abertura para escrita e `LANDLOCK_ACCESS_FS_TRUNCATE` como direito separado, disponível desde ABI 3. A política é herdada após `exec`, mas **não revoga escrita em FD já aberto**; direitos de FDs podem sobreviver inclusive à transferência entre processos. Assim, o launcher deve provar que não há FD gravável duplicado, mapping compartilhado gravável nem caminho que entregue um FD gravável ao Node. O ruleset candidato trata escrita, criação, remoção, referência e truncamento de arquivos; o direito `LANDLOCK_ACCESS_FS_IOCTL_DEV` disponível desde ABI 5 fica para revisão antes de promover uma barreira geral. Leituras/execuções necessárias continuam possíveis sob `no_new_privs`; ausência de ABI ≥3, erro em qualquer syscall ou política não conferida encerram a ativação antes do `exec`.

Em microprobes descartáveis na imagem `posta-systemd-fixture:20261202`, o kernel Docker `6.12.76-linuxkit`/aarch64 informou **Landlock ABI 6**. Sob UID/GID 23101, sem capabilities, com `no-new-privileges` e seccomp padrão, um ruleset `WRITE_FILE|TRUNCATE` sem permissões de escrita aceitou `O_RDONLY`, recusou `O_RDWR` e `O_RDONLY|O_TRUNC` antes e depois de `exec` e recusou reabertura `O_RDWR` tanto pelo caminho normal quanto por `/proc/self/fd/<fd-ro>`. O mesmo perfil retornou `EPERM` ao tentar criar mount namespace, com ou sem user namespace. Essa observação prova apenas suporte no contêiner da fixture; não exercitou F1a, a unidade systemd selecionada ou o host de produção. Um bind mount somente leitura exigiria `CAP_SYS_ADMIN` ou outra fronteira privilegiada, incompatível com o perfil atual; fica fora deste candidato.

**Focal systemd decisivo:** finalizar F1a no inode 0019, fechar e auditar todos os FDs `O_RDWR`/`O_WRONLY` e mappings graváveis no launcher de uma thread, aplicar Landlock antes do `exec`, e conferir no mesmo PID Node o FD4 `O_RDONLY`, a lista exata de FDs, a leitura autenticada e as recusas de `O_RDWR` pelo nome, alias e `/proc/self/fd/4`, além de `O_RDONLY|O_TRUNC`. Inode, modo `0600`, terminal, head, journal e sidecars devem conservar os valores esperados. Negativos: FD gravável ou mapping herdado, ABI <3/erro, política incompleta e reinício sem barreira recusam o lançamento; tentativa posterior de entregar FD gravável por canal herdado fecha a sessão. Repetir o POST deny-only pelo FD7; esse focal ainda não concede autoridade FD6, grant ou GET.

Após `exec`, o Node selecionado lê FD6 somente por `node:fs` e uma fábrica nova cria **nova** marca privada no seu `WeakMap` apenas depois de challenge único. O supervisor valida `SCM_CREDENTIALS`, PID/starttime, invocação, par/release/geração, intenção/terminal, lease e CAS **de fontes próprias**, antes e depois do challenge; o handoff é dado de comparação, não credencial suficiente. `hello` antecipado, perda de resposta, morte ou troca de peer e divergência revogam a tentativa sem reconexão. Não se altera o `WeakMap`/permit antigo para aceitar dados do caller.

**Teste decisivo anterior a GET:** no mesmo PID selecionado, observar intenção e terminal F1a reais, o mesmo lease continuamente bloqueado, CAS/bridge/supervisor vivos, FD6 credenciado após `exec`, FD4 somente leitura, ausência de qualquer caminho de escrita no Node e head/journal/sidecars intactos. Recusar terminal ou lease trocado, CAS morto, geração divergente, FD6 antigo, reexec/replay, FD gravável herdado e tentativa de `hello` antes da conclusão. O POST deny-only FD7 deve continuar a atravessar o par. Só então considerar uma sessão `snapshotOnly:true`; nenhum grant de escrita, GET ou envio decorre automaticamente.

## Ordem obrigatória e falha fechada

O bridge pode nascer antes do `exec`, mas não pode emitir `hello` nem grant antes de intenção e terminal duráveis, conclusão de ativação e prova do lease. A adoção só ocorre após o `exec` no **mesmo PID** e uma resposta a challenge fresco que vincule a invocação systemd e a declaração do par. Registrar a marca é a última etapa; em erro conhecido, timeout, ACK perdido, peer morto, CAS indisponível ou discrepância de inode/head/geração, fechar FD6 e a marca, sem reconectar ou trocar instância. Sem adoção confirmada, o FD7 continua deny-only. A prova `snapshotOnly:true` permanece distinta de escopo, grant de escrita, GET e autorização de envio.

## Protótipo anterior, sem autoridade

Antes de ligar a ativação F1a, provar uma **adoção topológica descartável**: o launcher entrega ao mesmo PID após `exec` FD6 e um handoff de uso único preso ao par/release/geração; uma fábrica isolada cria marca privada somente depois de um challenge de identidade a um peer de teste. Esse protocolo deve ter nome e resposta distintos do `hello` de recibos e nunca devolver `snapshotOnly`, lease observado ou grant. Conferir pelo observador root PID/starttime/cgroup/InvocationID, inode e peer FD6, FD7 independente, FD4/9 intactos e lista exata de FDs. Recusar handoff copiado/repetido, peer trocado ou morto, PID diferente, pin antigo, geração divergente, FD6/7/9 invertidos, FD extra, resposta tardia e tentativa de `hello` antes da conclusão. Repetir o POST deny-only pelo FD7 para provar que o novo canal não substituiu o domínio.

### Resultado do protótipo sem autoridade — 14/12/2026

A declaração V2 do par fixa um pipe de leitura no FD23. Antes do `fork`, o [launcher da fixture](../../scripts/posta-closed-e2-pair-openat-fixture.py) gera 32 bytes aleatórios por invocação. O filho recebe a chave em memória. O processo selecionado recebe a outra cópia pelo pipe, confere o tamanho e EOF e fecha o descritor. A chave não é argumento, variável de ambiente, arquivo de controle ou campo de telemetria.

O [módulo do Node](../../scripts/posta-closed-e2-topology.mjs) usa um nonce de 32 bytes e etiquetas distintas para pedido e resposta. O HMAC associa o hash do par, geração, invocação systemd, manifesto, PID e instante de início de ambos os processos e inode do FD6. O filho confere credenciais entregues pelo kernel, parentesco, cgroup e identidade do executável selecionado. Só responde uma vez. O Node exige resposta íntegra em até dois segundos, confere a conexão e consome a marca privada uma única vez. Os eventos públicos omitem o nonce, os MACs e a chave.

O [observador independente](../../tests/linux/probe-operational-closed-e2-live-pair.py) confrontou a prova com os processos em execução e confirmou o fechamento do FD23. Na variante instrumentada, o coordenador recusou o pipe consumido por outra referência, uma chave substituída, geração divergente, um processo de mesmo UID que respondeu sem a chave, uma conexão encerrada e um `hello` antecipado. O [teste de transporte](../../tests/closed_e2_topology_test.py) também repetiu uma resposta de execução anterior com um novo desafio. Esse último caso usa sockets sintéticos.

Essa marca só comprova o teste de identidade entre o launcher e o filho da fixture. A ativação F1a continua exigindo prova independente do lease contínuo, do CAS, das permissões do inode 0019 e da revogação após perda de um peer. O FD6 continua sem sessão de recibos. A única operação de domínio admitida no ensaio pelo FD7 termina em recusa.

### Continuidade do bloqueio exclusivo em Linux — 14/12/2026

O [launcher selecionado](../../scripts/posta-closed-e2-pair-openat-fixture.py) e o [observador](../../tests/linux/probe-operational-closed-e2-live-pair.py) usam a declaração do par V2 com um perfil próprio `POSTA_CLOSED_E2_CUSTODY_RO_V1`. Esse perfil experimental identifica um arquivo de controle vazio, próprio da fixture, com modo 0600 em diretório 0700. A seleção fixa a identidade dos dois. O coordenador abre o arquivo em leitura e tenta `flock(LOCK_EX | LOCK_NB)` antes de aceitar o par. Conserva a descrição aberta no FD24 durante o `exec`. O desafio V2 associa também dispositivo e inode à seleção. O filho observa o modo, o caminho, a identidade e o bloqueio exclusivo do PID selecionado pelo kernel, antes de responder e enquanto o canal estiver ocioso.

O ensaio separou duas perguntas para evitar que o próprio observador mantivesse o bloqueio indevidamente.

1. Em uma execução, o observador obteve pelo `pidfd_getfd` uma cópia da descrição antes de o coordenador aceitar a aplicação e outra após iniciar o Node. `F_DUPFD_QUERY` retornou 1 para as duas cópias e 0 para uma abertura independente do mesmo inode. O observador fechou as cópias antes de testar liberação.
2. Em execuções sem manter cópias, outro processo tentou adquirir o bloqueio antes e depois do `exec`. Recebeu `EAGAIN` ou `EWOULDBLOCK`. Após parar a unidade, conseguiu adquiri-lo. Com o arquivo previamente bloqueado pelo observador, a unidade recusou a inicialização.

Em uma execução separada, depois de o Node confirmar a identidade, o observador liberou o bloqueio via uma duplicata da descrição aberta. Com FD7 ocioso, o filho encerrou FD6, o Node fechou o canal de domínio e o observador confirmou o término do coordenador pelo pidfd. A verificação é periódica. O ensaio não comprova revogação instantânea nem exclusão de escritores que ignorem o bloqueio cooperativo.

O coordenador também verifica diretamente `/proc/self/fdinfo/24` durante o desafio, no consumo da marca e nas verificações seguintes. Só esse arquivo de metadados foi acrescentado à lista de leitura do coordenador da fixture. O observador confere os argumentos exatos dos dois processos. No teste sincronizado, o pai esperou o Node receber a marca válida, liberou o bloqueio e só então autorizou o consumo, mantendo FD6 conectado. O Node recusou o consumo e a reutilização. São observações pontuais, sem garantia de atomicidade para uma futura escrita.

### Ativação com trava de leitura em sessão viva

A [ativação F1a](../../scripts/main-checkpoint-receipt-fixture-activation.mjs) e o [supervisor de recibos](../../scripts/posta-receipt-supervisor-fd6-fixture.py) distinguem dois contratos. O fluxo V2 exige `O_RDWR`. A entrada separada `prepareReadOnlyLeaseCompoundReceiptActivationFixture` exige o arquivo de controle vazio em `O_RDONLY` com bloqueio exclusivo e inclui `leaseProfile=POSTA_CLOSED_E2_CUSTODY_RO_V1` na intenção assinada V3. O terminal V3 referencia o hash dessa intenção. O supervisor confere o perfil, o descritor e os dois protocolos juntos. Somente a trava é de leitura. O MAIN sintético muda de 0444 para 0600 no ensaio de ativação.

O [ensaio FD7](../../tests/linux/run-operational-campaign-revision-fd7.py) executou revisão e aprovação com duas versões de ativação, usando processos separados em Linux sem rede externa. Em `v4-ro-lease-ack-loss`, a confirmação da aprovação foi descartada depois do commit. O canal fechou, o cliente recebeu 503 e as tentativas com o mesmo UUID e com outro UUID foram recusadas. A base registrou uma revisão, uma aprovação, posição 2 e zero jobs.

**Limite da prova.** A reabertura de contexto existente exige V2. Perder a confirmação em V3 não autoriza reconexão ou nova aprovação automática. O ensaio systemd continua separado, com `lease:false` para F1a, sem sessão de recibos e sem abrir SQLite. O vínculo entre essa execução e os artefatos assinados ainda depende da projeção equivalente no launcher, do CAS e do perfil de ativação selecionada.

### Auditoria histórica após interrupção do coordenador

O [controlador Linux](../../tests/linux/run-operational-campaign-revision-fd7.py) inicia um observador fora do coordenador e reserva um socket Unix `SOCK_SEQPACKET` para a confirmação. O bridge repassa o FD10 apenas ao CAS, na combinação explícita de ativação V3 e revisão seguida de aprovação V4. O fluxo original continua sem observador. Antes de aceitar o registro, o controlador compara as credenciais entregues pelo kernel com o PID do CAS que fixou durante a inicialização, verifica o pidfd e confere a instância, o escopo, o perfil e o vínculo da ativação.

O CAS só propõe o registro após validar o pedido de confirmação. A gravação exclusiva do registro seguida de `fsync` do arquivo e do diretório é o ponto de persistência da evidência histórica. O controlador conserva o SHA-256 fora da árvore do coordenador. O CAS exige uma resposta do observador com esse digest para anunciar a confirmação em memória. Se a resposta for perdida, o serviço fecha o canal. O registro pode existir mesmo que o CAS nunca tenha respondido. Ele contém os dois estados consecutivos do journal, a identidade do pedido e o resultado mínimo, sem cookie, lista de destinatários ou conteúdo da campanha.

Após a morte do coordenador e a saída comprovada do CAS, o controlador obtém outra trava exclusiva e inicia [um processo Node novo](../../tests/helpers/receipt-restart-audit.mjs). A [auditoria](../../scripts/main-checkpoint-receipt-fixture-activation.mjs) confere a passagem de geração assinada, os materiais E2, o backup, os dois artefatos de ativação e o mesmo inode do MAIN. Abre a base apenas para leitura, autentica o journal e o checkpoint, compara as posições 1 e 2 com o registro independente e exige o mesmo UUID, digest, ator, tenant, campanha e revisão. A consulta exige sessão válida do proprietário no instante da leitura. Uma sessão expirada ou revogada impede consultar o resultado, sem apagar o recibo.

O retorno `historicalOnly:true` não concede contexto de operação, nova sessão FD6, fila ou envio. O controlador de teste sobrevive ao reinício e conserva os valores de referência. Não se demonstrou recuperação após perda do controlador ou do host, durabilidade de toda a autoridade, arbitragem entre gerações, reconciliação de uma transação sem registro externo ou repetição pública do POST no serviço selecionado. O perfil segue restrito à fixture Linux isolada.

### Equivalência de bytes da ativação V3 em 14/12/2026

O [projetor Python](../../scripts/posta_main_receipt_activation_v3_fixture.py) recebe a observação E2 fechada e seu hash, a instância e os descritores de origem, destino, backup e trava. A [sonda](../../tests/linux/probe-receipt-activation-v3.py) usa uma chave sintética fixa de teste. O projetor reproduz o enquadramento binário do checkpoint V2, a derivação de chave de migração e o MAC dos dois registros em ordem canônica, incluindo a quebra de linha final. A intenção registra o MAIN original 0444. O terminal prevê o mesmo inode em 0600 e inclui o hash da intenção.

No [ensaio de materialização](../../tests/main-checkpoint-receipt-migration-materializer.test.mjs), o carregador F0 confere a projeção contra um arquivo de pin separado. O processo Python recebe a trava compartilhada no FD24 e verifica o bloqueio exclusivo, os descritores de leitura, os sete materiais de migração e a ausência de publicação anterior. O processo retorna os bytes ao teste. O teste confere os três digests antes de iniciar o par de recibos e compara os dois arquivos byte a byte após a ativação JavaScript. Só o JavaScript publica os arquivos. A sonda não recebe a prévia JavaScript, os MACs esperados ou a autorização privada.

O consumo local descarta a permissão antes da primeira revalidação. O ensaio recusa reentrada, cópia por fork, repetição após falha, troca de descritores e perda da condição de validade antes e depois da entrega. A comparação com chave ou instância diferente precisa divergir nos dois digests assinados. Essa garantia é por prévia no processo. A eleição entre processos e gerações ainda depende do CAS.

A revisão independente destacou que uma falha na conferência final impede o retorno, mas não recupera bytes que a função de teste já recebeu. Por isso o consumidor apenas compara a projeção. Uma futura publicação terá de conferir a autoridade em cada transição e reconciliar qualquer gravação sem confirmação.

O executável selecionado pelo systemd continua em CLOSED. A sonda roda em outro PID, usa a projeção autenticada pelo controlador de teste e não abre o SQLite. A integração exige um perfil próprio para fazer a publicação durável no PID que executará o Node, observar a autoridade antes do terminal e bloquear reabertura para escrita.

### Publicação nativa e confirmação após exec em 14/12/2026

O [novo ensaio Linux](../../tests/linux/run-native-receipt-donor.py) separa a preparação administrativa da execução. O processo root prepara exclusivamente a fonte sintética 0018. O processo com UID e GID 23101 recebe a fonte e a configuração por descritores de leitura, confere o hash e o head e prepara a cópia 0018 e o candidato 0019. A cópia antecede F0. O destino 0019 permanece no mesmo inode durante toda a ativação.

O [lançador de teste](../../tests/linux/run-native-receipt-activation.py) recebe o FD4 de destino, o FD5 de backup, o FD9 de origem e o FD24 com a descrição aberta que detém o bloqueio. Cria o bridge, o CAS volátil e o supervisor FD6 usando o bootstrap de consulta. Antes de gravar, confere a eleição e a identidade dos processos por pidfds. A [publicação nativa](../../scripts/posta_main_receipt_activation_v3_fixture.py) consome a permissão local e compara os hashes do perfil e dos dois registros com a prévia independente do JavaScript. Só o Python publica neste ensaio.

1. Gravar a intenção com criação exclusiva e sincronizar arquivo e diretório. Confirmar o conteúdo, a continuidade da trava e os arquivos E2.
2. Pedir ao controlador sintético duas confirmações com desafios distintos, uma para o head e outra para a finalização. Conferir a resposta com a gênese do handover. Revalidar o vencedor no CAS.
3. Passar o inode original de 0444 para 0600 e sincronizá-lo. Um [processo de verificação](../../tests/helpers/receipt-native-head-check.mjs) confere a assinatura, a gênese, o catálogo e o journal, testa a exclusão SQLite e autentica o head com query_only. Só esse processo abre o MAIN para escrita e ele termina antes da publicação do terminal.
4. Repetir as conferências e persistir o terminal com criação exclusiva e sincronização do arquivo e do diretório. O supervisor compara os registros no disco, a trava e a confirmação do CAS antes de aceitar a conclusão.
5. Conferir os descritores restantes, recusar mapeamentos compartilhados graváveis e aplicar Landlock. Verificar a recusa de nova abertura para escrita pelo caminho e por FD4. Executar o [Node restrito](../../tests/helpers/receipt-native-post-exec.mjs) no mesmo PID. Ele confere PID, instante de criação, FD4 e trava antes e depois de um único hello pelo FD6. O supervisor confere as credenciais do remetente e observa o vencedor no CAS.

| Cenário | Resultado exigido |
| --- | --- |
| `live` | Intenção e terminal idênticos aos bytes de referência, hello válido após exec, sem escopo de operação |
| `denied` | Primeira observação da autoridade inconclusiva, intenção preservada, MAIN 0444, sem terminal nem repetição |
| `genesis-mismatch` | Divergência deliberada no compromisso esperado da gênese, saída específica 65 do autenticador, intenção preservada, MAIN 0600, sem terminal nem repetição |
| `authority-exit` | Término do CAS de teste após a confirmação dos dois registros, saída confirmada por pidfd e recusa antes de exec e hello |

O controlador de teste observa o mesmo hash do banco e ausência de WAL, SHM e journal nos quatro cenários. Os materiais são descartáveis. Uma falha após a intenção não apaga arquivos nem desfaz a troca de modo. Recuperar um caso incompleto ainda exige reconciliação externa.

**Limites.** A autoridade de migração é simulada pelo controlador. O CAS e o supervisor são processos reais de teste. O pai continua vivo e compartilha a trava. A referência de comparação chega pelo controlador, sem prova independente de uma seleção pelo systemd. A comunicação por FD6 usa o perfil de teste existente. O ensaio não cria uma marca de adoção operacional, não concede grant e não abre uma sessão de campanha. O FD7 da aplicação foi testado separadamente. O perfil CLOSED permanece inalterado.

## Par de ativação em systemd em 14/12/2026

O [ensaio isolado](../qa/story-1-1-activated-e2-pair-20261214.json) cria duas unidades de teste distintas do par CLOSED. A preparação termina, o controlador testa e libera a trava e o [lançador](../../scripts/posta-activated-e2-systemd-fixture.py) abre os originais e toma a trava de leitura FD24 com bloqueio exclusivo. A declaração protegida vincula a geração aleatória aos hashes dos auxiliares, entradas, seleções, unidades e lançadores. As duas confirmações sintéticas exigem desafios distintos, credenciais do socket, PID e invocação do coordenador selecionado.

Antes de substituir o processo pelo Node, o lançador confere novamente os pares, arquivos e descritores, aplica Landlock e testa a recusa de reabertura para escrita pelo caminho do MAIN e pelo FD4. Após a troca de programa, o [coordenador](../../scripts/posta-activated-e2-coordinator-fixture.mjs) confere a identidade do processo e a trava e exige a resposta exata do supervisor por FD6. O [observador externo](../../tests/linux/verify-activated-e2-pair.py) compara os executáveis e artefatos nos FDs 19–22, tenta adquirir a mesma trava por outra abertura e confere ambas as pontas de FD7 pelo kernel.

| Cenário | Evidência esperada após o hello |
| --- | --- |
| `--activated-e2-live-pair` | A mesma operação aparece na recusa do coordenador, na resposta FD7 recebida pela aplicação e no HTTP 503. |
| `--activated-e2-authority-exit` | O observador encerra exclusivamente o CAS descartável identificado por pidfd. A revogação e a saída do coordenador antecedem o POST. A aplicação responde 503 sem resposta FD7. |

Em ambos os casos, o controlador confere os hashes e inodes da origem, do MAIN e do backup, ausência de arquivos auxiliares SQLite, terminal e liberação da trava. A sessão HTTP é sintética. O perfil apenas confirma o estado e recusa a operação. A autoridade de migração simulada, o CAS volátil e o uso de `--allow-worker` para carregar a release de teste limitam esta prova ao contêiner.

## Decisões abertas antes de implementar autoridade

- Repetir os controles do perfil de teste sob a política de produção, com autoridade independente, auditoria de Landlock e seleção da release sujeita a QA.
- Definir formato, custódia, autenticação independente e consumo único do handoff pós-exec; como o supervisor vincula esse handoff ao CAS e à ativação sem confiar em bytes fornecidos pelo caller.
- Criar API de adoção e transporte FD6 por `node:fs`, separada dos tickets/`WeakMap` existentes; critérios de revogação após cada limite assíncrono e de recuperação após perda de resposta.
- QA da composição integral sob os dois processos selecionados, incluindo morte do preparador/bridge/CAS, reinício, competição de gerações e conservação de head, journal, originais E2 e sidecars. O CAS atual é de fixture e volátil; o host real e a origem V0 não foram qualificados.

Nenhuma decisão do proprietário é necessária para desenhar ou testar essa fixture local. Para a fonte real, ainda são necessários o plano V0 e as decisões administrativas da [Story 1.1.2](../stories/1.1.2.story.md), o pacote P2/backup/corte aprovado e, antes de qualquer transmissão, a aprovação específica da campanha e do envio. A decisão já registrada de invalidar sessões V0 não autoriza esses passos.

Até as decisões técnicas acima serem fechadas e testadas, a topologia FD6 é somente uma prova de descritores e o primeiro envio permanece **NO-GO**.
