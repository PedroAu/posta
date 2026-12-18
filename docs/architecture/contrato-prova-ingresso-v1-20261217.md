# Prova de ingresso V1 e primeiro patch integrado

17/12/2026 · @architect · candidato para revisão de @po, @qa, @data-engineer e segurança. Atende ao [Lote V da 0.2.1](../stories/0.2.1.story.md). A 0.2 segue Draft/NO-GO. POST continua em 503 ([coordenador](../../server/intake/operational-ingress-coordinator.mjs) devolve `httpStatus:503, ack:false, send:false`). ACK e envio seguem fechados.

## 1. Contrato de dados `POSTA_INGRESS_PROOF_V1`

**Codificação.** Documentos em JSON canônico igual ao do FD6 e do par de ingresso: `sort_keys`, separadores compactos, `ensure_ascii`, um `\n` final, até 4096 bytes, sem chave duplicada, NaN ou campo extra, com reserialização byte a byte ([posta_supervisor_ingress_pair.py](../../scripts/posta_supervisor_ingress_pair.py) `_canonical/_parse`; [perfil FD6](spool-fd6-closed-profile-v1-20261204.md) §1). Inteiros são strings `0|[1-9][0-9]{0,19}` e hashes têm 64 hex minúsculos, como `head` em [posta_main_checkpoint_preauthorization.py](../../scripts/posta_main_checkpoint_preauthorization.py). Opcional é `null` explícito ([contrato 1.1.1](contrato-local-continuidade-witness-story-1.1.1.md) §2). Cadeias MAC usam `frame()` com comprimento u32BE de [envelope.mjs](../../server/intake/envelope.mjs), como o ensaio do [Lote S](../../tests/helpers/ingress-503-evidence.mjs).

**Separação de domínio.** Cada digest ou assinatura usa o prefixo literal `posta/ingress-proof/<tipo>/v1\n` + bytes canônicos, no padrão do contrato 1.1.1. Os tipos são `genesis`, `notice`, `capture`, `record`, `observe-request` e `observation/ed25519`. Não reutilizar o HMAC de laboratório de [operational-owner-ses-first-write.mjs](../../server/intake/operational-owner-ses-first-write.mjs), que usa `JSON.stringify` sem domínio, nem as chaves do witness spool.

**Cadeias locais.** Os campos seguem o ensaio dos Lotes Q a T.
- Aviso *n*: `HMAC(K_notice, frame(["posta/ingress-proof/notice/v1", installationId, localGeneration, n, noticeId, mode, anterior]))`. Produzido pelo supervisor sob a trava curta ([decisão de transporte](decisao-transporte-veto-20261216.md)).
- Captura *n*: `HMAC(K_capture, frame(["posta/ingress-proof/capture/v1", installationId, localGeneration, n, digestAviso_n, mode, digestCifrado, anterior]))`. Produzida pela raiz privada do coordenador ([evidência após 503](ingress-evidencia-descadastro-503-20261216.md), passo 2).
- `anterior` na posição 1 é `H(genesis, {installationId, localGeneration})`.

**Registro de geração.** `kind` assume `open` ou `seal`. Os campos são exatos.

| Campo | Origem no repositório |
| --- | --- |
| `protocol`, `kind` | Novo, `POSTA_INGRESS_PROOF_V1` |
| `installationId`, `generationId`, `epochId` | Âncora MAIN lida por `SuccessionMaterial` |
| `localGeneration`, `bootId`, `supervisorInvocationId`, `releaseSha256` | Identidade de launcher V5. `localGeneration` é o UUID de `_supervise_allowlisted` |
| `coordinatorInvocationId` | Identidade runtime V5. `null` em `open` |
| `ledgerTipSha256` | `claim_sha256` da sucessão em [posta_generation_ledger.py](../../scripts/posta_generation_ledger.py) |
| `mainDev`, `mainIno`, `spoolDev`, `spoolIno` | Identidade física runtime V5. Spool é `null` no perfil sem FD3 |
| `noticeTerminal`, `captureTerminal` | `{position, digest}`. Em `open`: `"0"` e gênese |
| `coverage` | `complete` ou `unknown`, como no handler do Lote X |
| `pending` | Booleano. Verdadeiro se houver aviso sem captura ou intenção pendente |
| `receiverSocket` | `inactive` ou `unknown` |
| `previousRecordSha256` | `H(record, anterior)` ou `null` na gênese da instalação |

`coverage=complete` exige posições iguais, `pending=false`, `receiverSocket=inactive`, o par FD32 fechado e nenhum marcador de falha. Qualquer outro caso registra `unknown`, conforme o [ADR-021](decisions/ADR-021-corte-autenticado-ingresso-replay.md) §4. `open` sempre leva `unknown`.

**Frescor.** O sucessor gera `nonce=secrets.token_hex(32)` e envia `observe-request` com `installationId`, `predecessorSha256` (a ponta atual do ledger), `bootId` e `supervisorInvocationId`. O prazo é monotônico de 20 s, como em `obtain_authorization`. A resposta tem `payload={protocol, op:"observation", requestSha256, nonce, installationId, witnessRevision, state: genesis|open|sealed, record, recordSha256}` e uma `signature` Ed25519 em base64url canônico, calculada sobre o prefixo `observation/ed25519` mais `C(payload)`. Ela vale apenas dentro dessa sessão e nunca é guardada nem reaproveitada (Lote M).

**Primeira partida (instalação sem registro).** `state=genesis` significa apenas que o witness ainda não guarda registro. `require_sealed_predecessor` o recusa com `reason=witness-genesis`: não existe auto-selagem nem escritor de `seal` neste patch. A primeira partida com ingresso exige um `seal` semeado manualmente, nesta ordem:
1. Conter o receiver (`posta-receiver.socket` e `.service` inativos) e confirmar que o par FD32 está fechado.
2. Ler a ponta atual do ledger do supervisor (`claim_sha256` do último nó) e a identidade MAIN (`mainDev`, `mainIno`; `spoolDev`/`spoolIno` `null` no perfil sem FD3).
3. Montar o registro `kind=seal` com `coverage=complete`, `pending=false`, `receiverSocket=inactive`, `noticeTerminal` e `captureTerminal` iguais (posição `"0"` e digest de gênese na primeira vez), `ledgerTipSha256` igual à ponta lida e `previousRecordSha256=null`.
4. Gravá-lo no armazenamento do witness como `state=sealed`, por quem detém a custódia do witness, nunca pelo supervisor.
5. Só então iniciar o supervisor. Ele observa `sealed`, confere identidade e ponta, grava `open` e segue. Qualquer divergência recusa antes do claim.
O mesmo procedimento manual vale após qualquer queda que deixe `state=open` (§2). O fixture Linux reproduz a semente com `witness_state('sealed', ...)`.

**Produção e verificação.**

| Artefato | Produz | Verifica |
| --- | --- | --- |
| Cadeia de avisos | Supervisor | Supervisor antes do `seal`, recuperação sob contenção |
| Cadeia de capturas | Raiz do coordenador sob a trava global | Raiz e, por terminal informado no FD6, o supervisor |
| `open` | Supervisor depois do claim e antes de criar o par FD32 | Witness, que só aceita após `sealed` ou gênese com a mesma ponta |
| `seal` | Supervisor depois da contenção do receiver | Witness |
| `observation` | Witness | Peer pinado (assinatura) e bootstrap (vínculos e campos) |

**Custódia de chaves.** `K_notice` fica só com o supervisor e `K_capture` só com a raiz do coordenador. Cada uma é um arquivo root `0400` de 32 bytes, como as chaves de `SuccessionMaterial`. A credencial do witness fica só com a unidade peer. A chave privada do witness fica fora do host e a pública é pinada no manifest. Isso cumpre a [decisão de Pedro](../stories/0.2.story.md#1612--decisões-de-pedro-e-verificação-local-de-recebimento) de usar chaves separadas. A prova contém só posições e digests, sem token ou endereço.

O supervisor não tem Ed25519 na biblioteca padrão. O preauthorization atual já confia no peer pinado (`Peer.check`: cgroup, cmdline, hash do interpretador e do código) para o estado remoto de MAIN. A V1 repete esse modelo: o peer verifica a assinatura e o bootstrap confere eco e campos. Esse é um ponto de confiança explícito para revisão de segurança.

## 2. Quem detém e confirma o witness após a falha dupla

O risco do Lote U é a perda do aviso e do marcador local antes de alcançarem um observador independente. Com `open` gravado fora do host antes do primeiro byte possível, a perda de tudo que é local deixa `state=open`, e o sucessor recusa. O witness não precisa conhecer cada aviso para impedir a partida normal. Basta saber que a geração abriu e não foi selada.

| Opção | Base no repositório | Precisa ser verdade |
| --- | --- | --- |
| A. SQLite privado do supervisor, no modelo de [posta_owner_login_limiter.py](../../scripts/posta_owner_login_limiter.py) ou do ledger | `synchronous=EXTRA`, `application_id`, diretório root `0700` | Nada a contratar. Porém fica no mesmo domínio de restauração e disco e repete o Lote U. **Insuficiente sozinho** |
| B. Durable Object Cloudflare `operational-v2-closed` ([ADR-018](decisions/ADR-018-autoridade-externa-frescor.md)) | Ed25519, desafio e ledger SQLite append-only em laboratório | Conta e Access reais, custódia e rotação. O [ADR-020](decisions/ADR-020-continuidade-independente-witness.md) mostra que o DO é restaurável pelo mesmo administrador |
| C. Serviço em conta independente (escolha condicional do ADR-020) mais o contrato 1.1.1 | HTTP API, Lambda, DynamoDB condicional e chave própria | Conta com custódia separada da conta `620444453976`, protocolo e poderes revisados. Nada provisionado |

**Recomendação.** Definir a V1 independente do serviço e usar C como detentor, com um tipo de registro `ingress-generation` em partição e chave próprias. A segue apenas como cache local de diagnóstico. B fica como alternativa se Pedro preferir uma conta Cloudflare comprovadamente independente. Até a decisão, a partida normal com ingresso continua recusada, que já é o padrão seguro. **A escolha de conta, custódia ou serviço externo exige aprovação de Pedro e da PO. Este documento não cria recursos.**

## 3. Primeiro patch integrado (ordem para @dev)

Escopo: só recusa. Sem `seal` real, sem mudança no par FD32 (`POSTA_SUPERVISOR_INGRESS_PAIR_V1` e [posta_ingress_pair_peer.py](../../scripts/posta_ingress_pair_peer.py) intactos), no receiver, no coordenador ou no remetente.

1. **`scripts/posta_ingress_proof.py` (novo, só biblioteca padrão).** Codec, parser estrito, digests com domínio e validação de `record` e `observation` contra os vínculos esperados. Sem I/O.
2. **`posta_main_checkpoint_preauthorization.py`.** Criar `POSTA_MAIN_CHECKPOINT_PREAUTHORIZATION_V2` apenas para manifests com ingresso e manter a V1 intacta. `challenge()` acrescenta `ingress={nonce, observeRequestSha256}`. A resposta precisa trazer `ingress` com a observação verificada. Aceitar somente `state=sealed`, `record.kind=seal`, `coverage=complete`, `pending=false`, terminais iguais, `ledgerTipSha256 == predecessorSha256` e identidade física igual à de `SuccessionMaterial`. `finish_claim` V2 envia `open` e exige confirmação do witness antes de retornar.
3. **`prove_recovery_containment()`.** Com perfil de ingresso, incluir `posta-receiver.socket` em `sockets` e exigir a ausência de `/run/posta-public-intake/http.sock` e de `/run/posta-supervisor/ingress-pair.sock`, com `lstat` antes e depois. O gancho [90-stop-intake.conf](../../infra/aws/cutover/intake/posta-coordinator.service.d/90-stop-intake.conf) usa `--no-block`, por isso a ausência precisa ser observada, não presumida. Perfis sem a unidade conservam a lista atual.
4. **`recheck_preclaim()`.** Revalidar a observação já obtida na mesma sessão do peer (nonce, `predecessorSha256` e `check_predecessor`). Sem observação válida, não há claim.
5. **`_supervise_allowlisted()`.**
   - Recusar o caminho `prepare()` quando `ingress_pair_class` existir: ingresso só com sucessão autenticada.
   - Depois de `finish_claim` com `open` confirmado e antes de instanciar `ingress_class`, repetir a contenção do receiver.
   - Repetir a mesma checagem antes de `notify('READY=1')`.
   - O `finally` não grava `seal` nem limpa registros.
6. **Pins.** Incluir o novo módulo em `sources_for_policy` de [posta-supervisor-operational-v2.py](../../scripts/posta-supervisor-operational-v2.py) por uma **nova versão de política**, cujo número ainda não foi escolhido, com a chave pública do witness no manifest. As políticas 7 e 8 permanecem como estão.

**Aceite observável.** Com bootstrap e launcher selecionados pela release pinada, a partida é recusada antes do claim, sem novo arquivo `recovery-*.claim.json`, sem `ingress-pair.sock` e sem `READY=1`, em três casos:
- (a) o predecessor gravou `open` e foi encerrado antes de qualquer byte;
- (b) a tentativa volta a um prefixo anterior da cadeia, com `/var/lib/posta-supervisor` restaurado para uma ponta anterior à que o witness conhece;
- (c) `posta-receiver.socket` ainda está ativo ou o socket público ainda existe.

### Testes Linux

- **Unidade (UID 1001, sem rede, checkout somente leitura).** Vetores do codec, campo extra, CRLF, falta do `\n`, ordem trocada, domínio trocado, assinatura com outra chave, nonce repetido, prazo vencido e terminais divergentes. Para o bootstrap, usar as costuras já existentes em [posta_supervisor_bootstrap_test.py](../../tests/posta_supervisor_bootstrap_test.py) e [posta_generation_succession_test.py](../../tests/posta_generation_succession_test.py), como `patch geteuid` e `_claim_recovery_at` com dirfd.
- **Integração** em `posta-systemd-fixture:20261202`, no padrão de [run-checkpoint-preauthorization-systemd-fixture.py](../../tests/linux/run-checkpoint-preauthorization-systemd-fixture.py): `--network none`, `--cgroupns private` e repositório montado somente leitura. O bootstrap exige UID 0 dentro do contêiner, então o isolamento de privilégio vem do contêiner descartável. O witness de fixture é uma unidade separada com UID e diretório próprios e chave Ed25519 gerada em `/run`. Ele prova ordem e recusa, não custódia.
- **Controle positivo.** Com o witness semeado em `sealed/complete`, a partida chega a `READY` e o POST recebe 503, sem ACK nem envio.
- **Controles negativos explícitos.**
  - O bootstrap anterior pinado precisa chegar a `READY` nos casos (a) e (c). Isso prova que o teste detecta a lacuna.
  - Witness indisponível, observação reapresentada, `state=open` com marcador local íntegro e `sealed` com terminal local divergente são todos recusados.
  - O socket iniciado entre o claim e o `READY` é recusado.
  - Selecionar a release anterior sem a nova política com `open` pendente precisa ser recusado ou ficar registrado como lacuna.

## 4. Questões que bloqueiam

1. **Pedro/PO:** conta e custódia do witness (C ou B). Isso bloqueia a produção, não o primeiro patch.
2. **PO/@qa:** confirmar se "prefixo anterior" no Lote V é a cadeia do ledger (b) ou a release anterior. O plano cobre os dois, mas o aceite precisa de um oráculo único.
3. **Segurança:** aceitar a confiança no peer pinado para Ed25519, como hoje em MAIN, ou exigir verificação no supervisor.
4. **PO:** com `open/seal`, qualquer queda deixa `unknown` e exige um procedimento manual de selagem. A alternativa é um checkpoint por aviso, com rede no caminho do 503. Isso define a operação após quedas.
5. **@data-engineer:** arquivos e identidade física dos registros de avisos e capturas, e o número da nova política.

## Decisões provisórias do orquestrador — 17/12, sujeitas a PO/Pedro

1. **"Prefixo anterior".** O patch cobre as duas leituras como recusas separadas, cada uma com seu oráculo. Na regressão da cadeia (b), o witness selado registra uma ponta mais nova que a do ledger restaurado, e a recusa é `ledger-tip-mismatch`. O controle é a release anterior chegando a `READY` no mesmo estado. Na release anterior (c), o marcador `open` fica pendente no ledger. O ledger antigo o trata como arquivo órfão e recusa antes do claim. O controle é o mesmo estado sem o marcador, em que a release anterior chega a `READY`.
2. **Ed25519.** O supervisor não verifica assinatura. Ele confere apenas o formato, o eco de `nonce`/`requestSha256` e os campos. O peer pinado verifica a assinatura com a chave do manifest, como já faz com o estado de MAIN. O peer de produção não foi alterado e só fala a V1. Por isso a política 9 é recusada em produção até existir um witness escolhido.
3. **Operação após queda.** Só existem `open` e `seal`. Este patch grava apenas `open` e não tem escritor de `seal`. Qualquer queda deixa `open` e exige selagem manual. Nada no caminho do 503 usa rede.
4. **Detentor do witness.** A escolha entre C e B continua com Pedro. Os testes usam só um witness de fixture, com UID, diretório e chave próprios. Perfis com ingresso recusam a partida normal sem `ingress_proof` e `ingressWitness`. Isso também vale para as políticas 7 e 8 no bootstrap novo, com o caminho `prepare()` incluído.
5. **Política 9.** É a composição da política 8 mais `/opt/posta-supervisor/lib/posta_ingress_proof.py` e `ingressWitness.publicKeyEd25519`, uma chave Ed25519 crua em base64url. Vale só com `POSTA_SUPERVISOR_V3_SUCCESSION_V1` ou recuperação V3. As listas das políticas 7 e 8 têm digest fixado no teste e não mudaram. `prepare-supervisor-integrity.py` ainda não emite a política 9.
6. **Lacunas preenchidas pela opção mais conservadora do ledger.**
   - O marcador local é `recovery-<ponta>.ingress.json`, no diretório root `0700` do ledger. O arquivo é `0600`, criado com `O_EXCL` e `fsync` do arquivo e do diretório.
   - Cada nó da cadeia aceita um único marcador: `open` após claim normal e `seal` após claim de recuperação. O marcador é gravado pelo pin antes de o witness receber o `open`.
   - `releaseSha256` usa `releaseSelectionSha256` de `SuccessionMaterial`. `spoolDev/spoolIno` são `null`. O `open` leva `receiverSocket=unknown`.
   - A confirmação do `open` é uma nova `observation` assinada, de `state=open`, para um segundo `observe-request`. Não há novo tipo de assinatura.
   - O peer reconstrói o `observe-request` a partir do desafio e do `installationId` da âncora.
   - Avisos e capturas ainda não têm arquivos. A identidade física deles fica para @data-engineer.

**Decisão de Pedro (17/12, no chat):** a testemunha da prova de ingresso fica num serviço em conta AWS independente da conta do Posta (opção C). A criação dessa conta e qualquer acesso a ela continuam sujeitos a autorização específica.

## Desenho do ensaio de composição com política 9 — 17/12

Escopo: só infraestrutura de laboratório. Nada aqui decide custódia ou serviço externo. Alvo: provar `POST` 503 (ack/send falso) com receptor e coordenador reais sob o bootstrap novo, política 9 e witness de fixture selado.

### Estado verificado em 6fd8eaa

- `_prepare_checkpoint_succession` grava `build_v2_manifest(diagnostics=True,succession=True)` (política 6) e copia esse manifest para `normal-supervisor-manifest.json` (`tests/linux/run-operational-v2-systemd-composition-fixture.py`, linhas 432-470). O digest do manifest entra na seleção. Ele precisa ser final antes da sucessão.
- A política 9 exige `succession and ingress and certificate` e uma chave Ed25519 (`scripts/prepare-supervisor-integrity.py`, linhas 133-154). A política de papéis usa `build_v2_policy(..., ingress_proof=True)` (mesmo arquivo, linhas 160 e 263-266).
- O peer real (`scripts/posta-main-checkpoint-preauthorize.py`) não tem nenhuma referência a ingresso nem a `ingressWitness` (grep vazio). A biblioteca `scripts/posta_main_checkpoint_preauthorization.py` já traz o lado V2 (linhas 136-205).
- O peer de fixture `tests/linux/ingress-proof-fixture-peer.py` lê a chave do manifest (`manifest['ingressWitness']['publicKeyEd25519']`, linha 56) e verifica a assinatura com OpenSSL.

### Decisões

**1. Provisão (D1).** Novo modo `--ingress-proof-sealed`, que chama `_outer(application=True, diagnostics=True, ingress=True, certificate=True, checkpoint_v3=True, ingress_proof=True)`. Dois efeitos:
- A política de papéis (linha 594) passa a usar `ingress_proof=True`.
- `_prepare_checkpoint_succession` ganha o parâmetro `witness_key`. Com ele, grava `build_v2_manifest(diagnostics=True,succession=True,ingress=True,certificate=True,ingress_witness=chave)`.

Ordem obrigatória: witness inicia e gera a chave, manifest e política são gravados, a sucessão é preparada, e só então vem a semente do `seal`.

**2. Semeadura do `seal` (D2).** O driver da composição reusa `Witness` de `tests/linux/ingress-proof-fixture-witness.py` e os papéis de `tests/linux/run-ingress-proof-systemd-fixture.py`: `start_witness` (linha 196), `seal` (162) e `witness_state` (155). Hoje esses valores são constantes (`INSTALLATION`, `MAIN_DEV`, `MAIN_INO`). Na composição vêm de `anchor.json`: `installationId`, `mainDev`, `mainIno`. A ponta é a do ledger após `record_generation` (última linha de `_prepare_checkpoint_succession`), lida pela função `tip()` do runner (linha 152). Extrair `seal`, `witness_state` e `tip` para um módulo auxiliar em `tests/linux/`, para evitar copiar código.

**3. Peer de pré-autorização (D3).** O peer real não aceita a chave do witness, porque só fala a V1. Para o ensaio, instalar `ingress-proof-fixture-peer.py` no lugar do script do peer. Esse stand-in atesta o supervisor com a classe `Peer` real e relata MAIN como CONFIRMED de forma sintética. A fixação da chave é a do manifest (`ingressWitness.publicKeyEd25519`), coberta pelo digest do manifest. O peer não é código de produção. O resultado prova o supervisor, o ledger, o receptor e o coordenador reais. Não prova o peer de produção. Essa lacuna já está registrada acima ("Ed25519").

**Pré-requisito `bytes-real`.** A exigência existe em HEAD (linha 1739): `diagnostics and not diagnostics_positive` exige `providerDiagnosticsUnavailableObserved`. `--ingress-closed` usa `diagnostics=True`. O novo modo também usa, portanto a regra vale para ele. Na fase READY o provedor segue fechado, então a observação deve acontecer. Na fase de recusa não há READY, e a checagem deve ser condicionada a "READY alcançado". Não executei o modo para confirmar. @dev confirma na primeira execução.

### Plano ordenado para @dev

1. Extrair para `tests/linux/ingress-proof-roles.py` as funções `seal`, `witness_state`, `tip` e `start_witness`, parametrizadas por instalação e MAIN. O runner de ingresso passa a importá-las. Teste de não regressão: o runner antigo continua passando.
2. Em `run-operational-v2-systemd-composition-fixture.py`, adicionar o modo ao despacho (linha 1830) e o parâmetro `ingress_proof` a `_outer`, `_prepare_and_init` e à política (linha 594). Atenção ao seletor de unidade candidata (linha 494): a ordem atual escolhe `certificate` antes de `checkpoint-v3`. Verificar se a unidade escolhida carrega a fiação da sucessão. Se não, criar candidato próprio ou ajustar a precedência.
3. Instalar witness e peer de fixture. Gerar o manifest de política 9 com a chave real do witness.
4. Chamar `_prepare_checkpoint_succession(witness_key=...)`. Depois da sucessão, ler `anchor.json` e a ponta e gravar o estado do witness.
5. Executar em quatro fases no mesmo estado:
   - **Controle negativo A:** witness `open` (ou indisponível) recusa a partida. Sem READY, sem socket do receptor, sem POST.
   - **Controle negativo B:** `seal` com ponta divergente recusa (`ledger-tip-mismatch`).
   - **Positivo:** `sealed` correto leva a READY.
   - **Positivo, POST:** 503 com `ack=false` e `send=false`, sem chamada ao provedor.
6. Conferir, no negativo, que as asserções falham quando o witness é trocado de volta para `open` (prova de que o teste detecta a lacuna).

### Tamanho estimado

Cerca de 200-300 linhas: ~80 no módulo extraído, ~100-150 na composição, ~30 nas asserções. Risco principal: o seletor de unidade da linha 494. Tempo de execução em contêiner Linux: uma sessão, mais uma de depuração.

A leitura de autoridade pelo peer V2 continua não provada: o peer de fixture responde CONFIRMED sem ler a autoridade (`authorityReadByPeer: false`, leituras administrativas exatas `{sts:0,describe:0,get:0}`).

## Leitura da autoridade pelo peer V2 de produção (18/12)

**O que precisa ser provado.** O peer real, hoje só V1, lê a autoridade de MAIN antes de responder: `host.worker('observe-current')` e exige `remoteState=='CONFIRMED'`, `head`, `handoverSha256`, `admission is False` e `send is False` (`scripts/posta-main-checkpoint-preauthorize.py:70-72`). Na composição sem ingresso isso aparece como leituras administrativas `{sts:1,describe:2,get:1}` (`tests/linux/run-operational-v2-systemd-composition-fixture.py:1938`). Com a política 9, a fixture troca o peer por um stand-in que devolve CONFIRMED sintético sem ler (`...fixture.py:500-502`; contrato linha 147), e o ensaio afirma `{sts:0,describe:0,get:0}` e `authorityReadByPeer:false` (`...fixture.py:1889, 1938`). A obrigação provada por um peer V2 de produção é: o mesmo peer pinado, com a ramificação V2 (contrato linha 75), executa a leitura de autoridade V1 e só então relaya o `observe`/`open` da testemunha e verifica a assinatura Ed25519 (contrato linha 112). Ou seja, ele não pode apenas "atestar". A story registra a lacuna em `docs/stories/0.2.1.story.md:738`.

**É necessário para o primeiro envio?** Depende do perfil. O plano lista "peer V2 de produção" entre o que falta para produção (`docs/goal-posta-primeiro-envio-20261215.md:263`) e como próximo passo de laboratório (`:272`). O critério do goal, porém, é o envio único após validar versão, saúde, elegibilidade e supressões (`:13-15`), e não nomeia a política 9. A política 6 de produção segue em uso (`:279`). Conclusão: **é exigido se, e somente se, o primeiro envio rodar sob a política 9 ou 10** (política 9 recusa em produção enquanto o peer só fala V1, contrato linha 112). Se Pedro aceitar o primeiro envio sob a política 6, não é requisito; vira requisito do corte V2. Essa escolha não está registrada nos documentos e precisa de decisão de Pedro.

**Patch mínimo de laboratório.**
1. No peer real, ramificação V2 só para manifest com `ingressWitness`: depois de `observe-current` (linha 70) e antes de responder (linha 74), verificar a observação da testemunha e relayar o `open` em `finish_claim`. V1 intacta.
2. Novo modo `--ingress-proof-sealed-production-peer`: igual a `--ingress-proof-sealed`, mas sem a substituição das linhas 500-502, com o administrative release e o backend HTTPS de autoridade da fixture ativos e a testemunha de fixture por socket.

**Aceitação.**
- READY e 503 como no lote AJ.
- `administrativeReads == {sts:1,describe:2,get:1}` e `authorityReadByPeer:true` (ajustar as linhas 1889 e 1938).
- `open` confirmado e encadeado ao `seal`.

**Controles negativos.**
- Divergência de autoridade sob ingresso: zero claims, sujo preservado, `sts>=1`, `describe==0` (padrão da linha 1756).
- Mutante do peer que devolve CONFIRMED sem ler: o ensaio precisa falhar por leituras zero.
- Assinatura da testemunha adulterada ou chave diferente da pinada: recusa.
- Testemunha `open`: `witness-open`, sem READY.
- Peer V1 sob manifest de ingresso: recusa.

**Depende de Pedro/AWS.** Autoridade real (tabela DynamoDB e STS de MAIN) e a release administrativa de produção, a conta AWS independente da testemunha (opção C) com a chave pública pinada, e a autorização de qualquer leitura real. O laboratório só prova o protocolo com autoridade sintética.
