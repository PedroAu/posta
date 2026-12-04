# QA independente — emenda de posse FD29/30 da Story 0.2.1

**Escopo:** revisão da [emenda @architect](../architecture/spool-v5-channel-ownership-amendment-20261204.md) em `bb2aeb3`, do [handoff anterior](../architecture/spool-five-process-release-profile-v1-candidate-20261204.md), da [Story 0.2.1](../stories/0.2.1.story.md) e dos verificadores V2 atuais. Nenhum recurso AWS, SQLite real, serviço ou provedor foi acessado. Esta revisão não usa os protótipos V5 ainda não selecionáveis como prova funcional.

## Pareceres separados

| Gate | Parecer @qa | Fundamento |
| --- | --- | --- |
| Desenho para @po revalidar `Ready` de implementação **local fechada** | **GO documental** | O novo dono único de I/O, a transferência fixa dos quatro FDs, emissor/recebedor de credenciais, ordem de fechamento, fases do monitor e oráculos de falha estão definidos de modo testável. A fixture Linux abaixo reproduz três semânticas críticas. O status permanece `Draft` até decisão @po. |
| Selecionar release/policy V5 ou aceitar AC1–6 | **BLOCK** | Não há bootstrap, monitor, verificador, launcher e seleção V5 integrados com cinco processos sob systemd. FD set real do Node, idle/FD6 e falhas em cada fase ainda não foram provados no código novo. |
| Grants spool, ingresso, ACK, `DeleteMessage` ou envio | **BLOCK** | O perfil é selado para recusar begins; a Story 0.2 mãe permanece `Draft/NO-GO` e autoridade/witness/fence externos não estão compostos. |

## Cotejo com o código atual

- O runtime Node pinado usa `--no-addons` em `scripts/posta_supervisor_release_v2.py`; a pilha V2 atual não tem cliente Node `recvmsg`/`SCM_CREDENTIALS` para FD29/30. A emenda remove essa premissa e deixa Node com A29/A30 passivos.
- `scripts/posta_supervisor_role_profile_v2.py` exige **três** PIDs no cgroup do coordinator e valida os FDs do Node por **subconjunto** (`_proc_fd_set(main_pid) >= expected_fds`). Esses verificadores não provam o perfil de cinco processos nem a ausência de cópias/FDs extras; a emenda corretamente exige especialização sem aplicar V2 a um subconjunto fabricado.
- `scripts/posta-supervisor-bootstrap.py` chama `scope_server.poll` em loop de `stop.wait(interval)` (padrão de 1 s). O futuro monitor V5 precisa selecionar prontidão de A29/A30 continuamente e priorizar byte/EOF/HUP idle antes de um FD6 simultâneo. A fixture testa que ambas as prontidões podem coexistir; **não** testa o monitor futuro nem seu prazo.
- O padrão de `scripts/posta_supervisor_ingress_pair.py` autentica um bootstrap e transfere descriptor por `SCM_RIGHTS`, mas é outro protocolo e entrega outro conjunto de FDs. A emenda exige adaptador pinado próprio, um `offer` de quatro FDs em ordem e verificação pós-exec, sem reutilizar identidades daquele par.

## Prova Linux reproduzida

Em Docker Linux/arm64 `python:3.13-slim` (imagem `sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7`), rede desligada, filesystem read-only, `--cap-drop ALL` e limite 64 PIDs:

```sh
docker run --rm --network none --read-only --tmpfs /tmp:rw,nosuid,nodev --pids-limit 64 --cap-drop ALL -v "$PWD":/workspace:ro -w /workspace python:3.13-slim python tests/linux/run-spool-v5-ownership-probe.py
```

Resultado: `bootstrapFourDescriptorsAndCreatorPeer=true`, `helperParentDistinctFromCreatorAndEof=true`, `idleReadinessBeforeFd6=true` (**3/3**). O teste envia A29/B29/A30/B30 em um único `SCM_RIGHTS` com `SCM_CREDENTIALS`, valida ordem e identidades `(dev,ino)`, recebe credencial do emissor e verifica que `SO_PEERCRED` das pontas B continua identificando o processo criador depois da transferência. Um helper filho de launcher separado comprova que `PPID=launcher` e `SO_PEERCRED=supervisor` podem coexistir, com EOF após a última cópia B fechar. O último caso põe um byte idle e um frame FD6 prontos no mesmo ciclo e verifica que o primeiro pode ser observado sem consumir o segundo. São **oráculos de semântica do kernel e de ordem da fixture**, não bootstrap, monitor ou cinco processos reais. Não verifica `MainPID`, startTick, UID/GID de instalação, cgroup, parser, ACK, persistência ou grant.

A fixture anterior `tests/linux/run-spool-closed-peer-framing-probe.py` foi repetida na mesma imagem e retornou quatro propriedades verdadeiras: credenciais em leituras parciais/default e detecção de duplicata imediata/tardia. Essas propriedades seguem necessárias; ainda não provam o parser V5.

## Gates locais

Na worktree QA isolada, `npm run lint` passou com seis infos e zero erros; `npm run typecheck` e `npm run build` passaram. `npm test` terminou com **2.291 testes, 2.196 PASS, 95 skips, zero falhas**. `npm run test:python` terminou com **817 testes, 94 skips, zero falhas**. Para cumprir os invariantes das fixtures Python no macOS, usei TMPDIR privado/canônico sob `~/.codex` e GID `staff` apenas no diretório `tests` desta worktree; não houve mudança de conteúdo. O runner Python no macOS não executa a fixture Linux, por isso as duas fixtures foram rodadas explicitamente em Docker. `git diff --check` e links locais deste incremento passaram.

Logs locais SHA-256: fixture nova `2420b233724d064f7814a62dfcfafa6894bbf21f4a91e4cd22f36c828a4d48f3`; framing `7d5c31c1baca5ae15370062f382e8bc835918b2a33f7285a4a8793e99880a78b`; lint `dc2c2e18fddae7d103635269626262cd9c0baf09ae1051ff8b4064af3b5d964c`; typecheck `809ef3abe4a6d21938a073d6e19ae7a489347937b99131a3ee1ed12ce36dadb5`; build `f17747c6a6190f748889aac1add3c2115cead0e2b521da4b7645df5e81e712f5`; Node `249b8bd47a329d47f53e06855e447763a28aed5fa9e434713a12520094d4d445`; Python `62314611284cf3ecb946fd9512cf60fd9cdef2cf785d8cbd8f4f155148302257`. A fixture nova versionada tem SHA-256 `c12b5faee20a19795d3a7ab33eff8ca6227d6fe1e80c1e85644e766c1401ebc2`.

## Negativos necessários antes de seleção/aceite

1. `acquire` duplicado/tardio/Node, identidade de launcher trocada, `SCM_RIGHTS` com 3/5/invertidos ou `MSG_CTRUNC`, perda de ACK e cópia B residual: nenhuma convergência ou escopo.
2. Cinco processos e FDs exatos em startup, recovery e teardown; helper extra/ausente/invertido, endpoint cruzado, UID/GID/cgroup/InvocationID/source/release/FD31 divergente e runtime Node com FD interno não inventariado: recusa fechada. O Node é passivo por código pinado; injeções de read/write/close devem revogar ou falhar sem grant.
3. Credencial do Node em B, de helper errado em A, ancillary ausente/extra/direitos, frame parcial/extra, nonce repetido, EOF, timeout e bytes tardios entre `probe`, `_check`, begin/permit/end e resposta: revogação da sessão inteira. `EAGAIN` não certifica ausência futura.
4. Idle e FD6 simultâneos, inclusive durante probe do outro par; o monitor real precisa priorizar revogação e não consumir tardio como próximo frame. Resultado remoto/commit anterior sem confirmação continua `UNCERTAIN`, sem redispatch.
5. Regressão do perfil V4 e da seleção histórica; V5 fechado deve observar zero grants/scope spool, ACK, `2xx`, `DeleteMessage` e envios. Fixtures unitárias não substituem a prova de release sob systemd isolado.

**Limite de lifecycle:** a emenda resolve a premissa que derrubou o `Ready` anterior como **especificação**. A decisão de voltar a `Ready` cabe a @po, somente para implementar recusas locais. Bytes/hashes finais, inventário dos FDs internos Node e a prova de cinco processos são entregáveis de aceite, não prova trazida por este parecer.
