# QA independente — proveniência e fases V5

Story [0.2.1](../stories/0.2.1.story.md), revisão do [handoff de topologia](../architecture/spool-v5-topology-and-fd-proof-handoff-20261204.md) em `584e796` contra o WIP @dev `e447ec9`. Esta é revisão de desenho; não seleciona release, executa sistema produtivo ou usa AWS, SQLite real ou provedor.

## Pareceres

| Gate | Parecer @qa | Razão |
| --- | --- | --- |
| Continuar implementação isolada de receipt, `accepted`, monitor e inventário diagnóstico | **GO documental** | O handoff separa proveniência original do par, transferência one-shot, ACK terminal e fases estruturais sem recorrer a um boolean de mock nem criar caminho de grant. Os oráculos de falha e de processo estão definidos para implementação e revisão. |
| Selecionar perfil/release V5 ou aceitar AC1–6 | **BLOCK** | A proveniência, o terminal `accepted`, o verificador integral e as fases ainda não estão compostos no checkout selecionável. Falta inventário real Node/libuv/SQLite por fase e policy exata, cinco processos sob systemd e testes adversariais sobre o código novo. |
| Ingresso, ACK, `DeleteMessage` ou envio | **BLOCK** | A Story 0.2 mãe permanece `Draft/NO-GO`; o perfil V5 desta filha só pode recusar begins spool, sem autoridade/fence de envio. |

## Cotejo de risco com WIP e código atual

1. Em `e447ec9`, `_offer` cria dois socketpairs, mas `take_supervisor_channels` chama `verify_bootstrap_topology(owner, identities, generation)` e os testes aceitam `verify_bootstrap_topology=lambda ...: True`. Quatro `(dev,ino)` distintos não provam que A/B saíram das **mesmas chamadas**. O handoff exige receipt interno guardado nos objetos originais da instância selecionada, resolução pelo verificador real e transferência one-shot para o monitor. Troca de ponta, receipt reconstituído/outra geração, B residual e cópia extra devem falhar antes de runtime.
2. No commit `e447ec9`, o launcher retorna após enviar ACK, enquanto o servidor ainda exige Python launcher em `_check_owner()` no próximo `poll`; exec válido pode vencer a inspeção. O handoff acrescenta resposta terminal `accepted` autenticada antes de fork/exec e fase `transferred` que deixa de exigir o argv Python. O WIP não comitado observado durante esta revisão já contém `receive_accepted`, mas seus bytes podem mudar e **não** provam o fluxo selecionado. Perda/duplicata de `accepted`, ACK perdido e fork/exec imediato devem ser testados com interleavings determinísticos.
3. A ordem `launcher-authenticated → transferred/forking → node-structural → channels-transferred → probing → runtime` quebra a possível circularidade entre `verified_spool_peers()`, monitor idle e `_check` FD6. O verificador estrutural não pode chamar o monitor; mode(runtime) só responde depois de inventário e dois probes. Subconjunto artificial de PIDs ou espera por `sleep` não é transição válida.
4. O V2 atual exige três PIDs no cgroup e admite FDs Node por subconjunto. O handoff requer cinco PIDs exatos e igualdade de papéis/quantidades, mas **não fornece ainda** os papéis internos reais de Node, libuv e SQLite. A fixture diagnóstica precisa usar a seleção Node/bundle/argv candidata e bancos sintéticos, capturar `/proc` em fases com barriers, repetir e explicar cada classe. Não transformar uma fotografia em allowlist, nem aceitar `anon_inode`/socket/WAL por nome ou faixa genérica. Caso não seja possível distinguir a identidade exigida, manter V5 não selecionável.

## Testes e limites

Reproduzi em Docker Linux o teste local WIP `tests/spool_closed_peer_test.py`: **12 casos, 11 PASS, 1 skip, zero falhas**, com shell como PID1 para que o supervisor Python tenha PID >1 e capacidades de `setuid/setgid` necessárias à fixture. Tentativas iniciais com Python como PID1 ou `--cap-drop ALL` falharam por essas pré-condições do ensaio; não são falhas do handoff. O teste usa mocks para o verificador de topologia e não exercita receipt original, `accepted` selecionado, cgroup de cinco processos, FD set completo ou systemd. Os testes QA da emenda anterior verificaram somente semântica Linux de transferência/PPID/EOF/prioridade (3/3) e framing (4/4).

`git diff --check` e links locais deste parecer passaram. Da revisão QA anterior `ec44b87` até `584e796`, só documentos mudaram; os gates registrados naquele recorte para os mesmos bytes de produção foram lint, typecheck, build, Node **2.196 PASS/95 skips/zero falhas** e Python **817 testes/94 skips/zero falhas**. Não repeti suites completas para esta revisão documental. Esses gates não provam o WIP V5.

**Próximo gate:** @dev implementar receipt/`accepted`/monitor e fixture de inventário em branch isolada; @architect revisar a policy exata após capturas; @qa exigir negativos de socket estrangeiro, holder extra, reordenação, corrida ACK/fork/exec, fase transitória, FD interno extra/trocado e resposta runtime prematura. Somente então avaliar seleção de fixture e aceite funcional. O `Ready` atual da 0.2.1 limita-se a desenvolver o perfil local fechado.
