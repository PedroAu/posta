# Story0.2.1 — revisão arquitetural ab509a0 e remediação6254abe

04/12/2026. Checkpoint solicitado **ab509a00becfe52ab30643358dcb86df3371633b**, worktree de revisão `/private/tmp/posta-v5-ab509-review-20261204`. Durante a revisão, @dev corrigiu o finding em **6254abe3afd26305391d58b5d7e2fe595f3ec18f**, examinado separadamente em `/private/tmp/posta-spool-v5-implementation-20261204`. Ambas as implementações continuam não selecionadas. Referências: [Story0.2.1](../stories/0.2.1.story.md), [posse única](../architecture/spool-v5-channel-ownership-amendment-20261204.md) e [handoff estrutural](../architecture/spool-v5-topology-and-fd-proof-handoff-20261204.md).

## Veredito separado

**GO para continuar implementação local sobre6254abe e construir a fixture diagnóstica de bundle/argv reais. BLOCK para selecionar V5, aceitar AC2/AC5 ou afirmar inventário fechado.** ab509a0 isolado tinha uma lacuna no vínculo geração/lifecycle do monitor, reproduzida abaixo e corrigida pelo patch. Nenhum verificador real de holders/cgroup/release existe ainda; mocks atuais não completam a prova. V4 deve permanecer intacto. Não houve AWS, DB real, grant, ingresso, ACK ou envio nesta revisão.

## Accepted e receipt

A ordem de transporte foi corrigida: servidor verifica ACK, marca transferred e envia accepted; o launcher valida credencial/schema/requestId, aguarda EOF terminal, repina owner e só então retorna para o futuro fork/exec. O deadline é compartilhado20s. Após ACK o poll retorna sem reaplicar a exigência de launcher Python. Isso elimina por construção a corrida anterior ACK→retorno imediato. Os testes cobrem espera por fechamento, duplicata e direitos extras. **Ainda falta** launcher real executando fork/exec imediatamente após retorno e supervisor real sob escalonamento adversarial: o ensaio bootstrap usa thread e `_owner` sintético. Não tratar esse ensaio como prova dos cinco processos.

O receipt original agora nasce junto às duas socketpair, guarda os próprios objetos/pairs, filenos, identidades e owner/geração; o verificador deve resolver a instância original, e take exige inspeções antes/depois de fechar B. A passagem dos A ao monitor exige objetos exatos e é consumida uma vez. Isso corrige a interface anterior baseada só em tupla de inodes. A origem continua ancorada no módulo/profile selecionado, não em uma classe Python inacessível por introspecção: não afirmar resistência contra código arbitrário/root dentro do supervisor.

**Finding reproduzido em ab509a0:** o construtor do monitor recebia generation separada sem compará-la ao receipt; `_fresh` só comparava verifier.closed_generation e não revalidava pair/receipt. Um probe de interface com sockets reais e verifier sintético mostrou `crossGenerationMonitorConstructed=true`, `freshAcceptedCrossGeneration=true` e `freshAcceptedClosedPair=true`. Isso não foi exploit de runtime selecionado, nem prova de topologia: demonstra a checagem ausente no componente. Evidência/script ficam versionados.

**Remediação6254abe:** consumo compara geração do monitor, receipt e pair e grava a identidade do próprio objeto monitor. `_fresh` chama `_check_monitor_receipt`, que revalida pair/profile/receipt/fase/geração/monitor e `_fresh` do pair. Li o diff e reproduzi14/14 testes Linux, incluindo monitor verdadeiro recusando geração trocada e revogando após pair.close. O finding está corrigido no patch; não retroatribuir PASS ao ab509a0 puro.

## Coletor sintético: alcance real

`run-spool-v5-node-fd-diagnostic.py` executa `/usr/local/bin/node -e` com readline, stdin/stdout pipes e duas bases próprias em `/tmp`, em ordem main→spool. Emite somente classes, números, metadados e papéis sintéticos, declara `candidateBundle:false`, `selectionAllowed:false`, `allowlistGenerated:false`. É um coletor útil e seu teste PASS confirma o contrato de saída; **nenhuma contagem observada é allowlist**.

Não é o argv com FD19/20/21/22, loader/bootstrap, permissões e `--allow-worker` da release; não usa a árvore de helpers, pares herdados, FDs opcionais, fontes/cgroup ou inicialização reais. A ordem do entrypoint atual é witness/authority → contexto spool → contexto main → negociação FD6 runtime, diferente da microfixture. `epollWatchFds` por número sem identidade do alvo, inode genérico de anon_inode, ausência de UID/GID/mount/rdev/startTick/flags normalizados e uma única leitura de `/proc` não fecham procedência ou ABA. O coletor não afirma que fechem.

Antes de reutilizar o coletor no ensaio maior, dar deadline a cada barreira/leitura (o script standalone usa readline sem timeout; o teste externo atualmente limita15s), matar/recolher o filho em erro e revalidar PID/startTick e conjunto de FDs antes/depois da captura. Esses requisitos são do harness diagnóstico, não uma alteração de autorização operacional. Stderr/saída de falha também não deve despejar dados/configurações; coletar só metadados redigidos. Não remover contenção do container para facilitar coleta.

## Próxima fixture mínima — bundle/argv reais, ainda sem admissão

1. **Congelar uma variante.** Runtime Node exato/arquitetura/SHA, imagem e fontes6254abe ou sucessor revisado; bundle do entrypoint candidato via packager real, loader/bootstrap e builtins/metafile auditados, launcher/units/pins em diretório descartável. Reusar a construção de `tests/linux/build-operational-writable-context-release-fixture.py` e isolamento de `run-operational-v2-systemd-composition-fixture.py`; não herdar seus PASS como prova V5. O produto da coleta é diagnóstico não selecionável, não um root manifest produtivo aprovado.
2. **Executar bytes reais.** Node por `/proc/self/fd/19`, bundle/loader/bootstrap reais nos FDs20/21/22 e argv/permissions exatos da candidata, com os quatro helpers em seus execs/sourceFDs e UID/GID reais da fixture. Não usar `node -e`, wrapper readline, novo addon, netlink/ptrace ou libuv substituído para estimar o inventário. A preparação de fixture pode ser própria e declarada; qualquer adaptação do entrypoint muda os bytes e deve ser rotulada como tal, não equivalente ao bundle final.
3. **Bases e peers locais.** SQLite sintético consistente com os schemas/anchors da fixture, FD3/4 e pins distintos, authority/witness main sintéticos explicitamente marcados e peers spool fechados6254abe. Sem credenciais/rede externa. Testar primeiro **uma combinação normal concreta** dos opcionais7/8/9/32/33, documentada; outras combinações/recovery não ficam autorizadas por essa coleta.
4. **Barreiras sem circularidade.** Capturar preexec após close-unlisted, helpers executados, Node inicializado nos pontos observáveis, spool aberto, main aberto e antes da resposta mode(runtime). O entrypoint abre os contextos antes de pedir mode; esse pedido pendente é uma barreira útil para capturar o inventário sem conceder runtime/grant. Intercalar accepted/fork/exec deterministically com sinais de harness que apenas solicitam observação, nunca fornecem identidades. Se um estado não pode ser observado sem modificar o bundle ou passar por uma admissão ainda inexistente, marcá-lo **não coberto**; não inventar mode/grant/boolean de verifier para avançar. Esta primeira fixture pode terminar fechada nessa fronteira.
5. **Captura externa.** Supervisor/coletor lê proc de todos os cinco processos e holders de endpoints, com owner/startTick/cgroup/InvocationID antes/depois. Capturar dev/ino, type, flags/acesso/CLOEXEC, ownership, mount e metadados específicos de eventfd/epoll/pipe/device, sem conteúdo DB, paths sensíveis, argv bruto ou env no relatório. Para epoll, resolver tfd ao papel/identidade do alvo observado, não aceitar só número. Para SQLite, derivar papéis DB/WAL/SHM da cadeia e inode conhecidos; não inferir pelo sufixo textual ou tamanho mutável.
6. **Repetição e contraprovas.** Cold starts, perda de accepted, exec imediato, helper faltante/extra/trocado, alias A/B em FD extra, B retido no supervisor, erro de SQLite, cleanup e teardown. Conferir fechamento/reap/zero scopes. Colher múltiplas observações sob condições controladas; uma fotografia não vira policy. Os testes de pares devem usar supervisor PID>1 (`docker --init` ou systemd privado), condição real dos helpers.
7. **Revisão da tabela.** Entregar matriz recurso→fase→cardinalidade→flags→origem/identidade→fechamento, vinculada aos hashes, com papel para **cada** FD. @architect/@qa aprovam o matcher exato antes do verifier selecionável; nenhuma regra remaining/anon_inode/fd>=N/subset. Post-mode/domain operations/recovery e variantes opcionais ainda não observados permanecem bloqueados até provas específicas. Só depois há composição selecionável de fixture para testar novamente, sem grants spool.

A coleta pré-runtime torna concreto o próximo passo sem depender de um verifier permissivo e não fecha todo o lifecycle. Se os FDs internos exigirem observação que o modelo atual não fornece, o resultado correto é BLOCK com esse recurso identificado, não ampliação automática da allowlist.

## Execuções e limites

Imagem `node:22.23.5-bookworm`, rede none, --init, pids64, tmpfs /tmp e /run, fontesread-only; Python root somente no container descartável. `POSTA_V5_ISOLATED_FIXTURE=1 POSTA_V5_DIAGNOSTIC_FIXTURE=1 python3 -B -m unittest tests.spool_closed_peer_test tests.spool_v5_fd_diagnostic_test -v`:

- ab509a0: **13/13 PASS**,0,603s.
-6254abe: **14/14 PASS**,0,593s.
- Probe independente de interface reproduziu o finding acima no ab509a0; fonte e JSON preservados, sem peer autenticado/runtime selecionado.

A tentativa inicial sem --init teve falhas porque o criador supervisor era PID1, recusado corretamente pelo helper; isso foi corrigido no comando, não no produto. Os tempos não são benchmark. Não rodei suíte geral nem fixture systemd real. `git diff --check` desta revisão documental PASS. Gates/QA/lifecycle da integração continuam próprios; nenhum status de story alterado.

Evidências SHA256:

- `docs/qa/v5-ab509-architect-tests-20261204.log`: `c35e5479d1bf951f532bd186ce696303635238306a2a1db55c34551002f9e3b2`.
- `docs/qa/v5-ab509-receipt-interface-probe-20261204.json`: `d694f719a42e76d8d75664be88e4709ee45701502e8ef9bab42d59829a4e34dc`.
- `docs/qa/v5-ab509-receipt-interface-probe-20261204.py`: `eeb36c1b143bd115ef862d19265cd1a8d13b6dd277efa701b3a48bb4c3534303`.
- `docs/qa/v5-6254abe-architect-tests-20261204.log`: `acecc4dfd9a80aebb68c8fa36ac555f4a349c3e8c3116ad31a1f26f391277b25`.
