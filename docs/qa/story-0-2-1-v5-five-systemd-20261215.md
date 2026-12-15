# Story 0.2.1 · Cinco processos no cgroup do coordenador

**Lote F · 15/12/2026 · AC1–3, 5 e 6.** O Node e os quatro auxiliares executaram juntos sob systemd. O servidor FD6 recusou o runtime após verificar a composição parcial. O [gate de transferência](../architecture/spool-v5-real-launcher-handoff-next-cut-20261204.md) permanece bloqueado.

## Avanço sobre o [lote E](story-0-2-1-v5-fd6-pair-systemd-20261215.md)

- **AC1.** O lançador de teste negocia V5 em recovery. Após `accepted` e EOF no par original, usa a barreira pós-exec do lote E para os auxiliares spool e invoca `_start_authority_v2_channel` e `_start_witness_observe_channel` do launcher do projeto. Esses iniciadores conferem os pins e executam os dois auxiliares MAIN reais. Todos os filhos devem atingir os descritores, argv e fonte pós-exec antes da troca do lançador por Node via exec. O supervisor verifica a continuidade de PID, início, FD6 e invocação.
- **AC2.** O Node 24.23.0 executa um cliente de teste restrito com o parser real `parseClosedSpoolMode`. Ele valida a resposta inicial repassada pelo launcher, mantém passivos os canais dos auxiliares e solicita runtime no mesmo FD6. O supervisor exige cinco PIDs no cgroup, PPID correto, executável, argv, UID/GID, papel e conjunto exato de FDs dos filhos. Os auxiliares MAIN recebem o ambiente mínimo dos iniciadores originais, sem `INVOCATION_ID` próprio. O ensaio usa o vínculo com o pai e a unit para esses dois filhos. Não foi atestada a orientação de cada socket MAIN pelo kernel.
- **AC2.** A leitura dupla de PID, FD e fdinfo usa as primitivas do coletor estrutural e verifica o alvo de cada registro epoll por número, dispositivo e inode. Como as fontes Python usam caminhos `/proc/self/fd`, a comparação de intérprete e script usa o FD do próprio filho e o arquivo pinado. O supervisor coleta sua própria tabela separadamente, excluindo o FD temporário da enumeração. As quatro pontas originais precisam aparecer uma vez cada no supervisor e nos papéis esperados do coordenador.
- **AC3 e 5.** O perfil incompleto sempre retorna falso em `verify_bootstrap_topology`. A tentativa real de transferência fecha as quatro pontas no supervisor. Uma nova leitura verifica a ausência desses inodes em sua tabela. FD6 permanece em launcher com `converged=False`. A solicitação do Node termina em EOF, sem resposta positiva nem escopo. O driver exige sucesso das duas units, remoção dos sockets e cgroup do coordenador ausente ou vazio após a parada.

## Inventário observado

| Papel | Descritores observados no cenário de referência |
| --- | --- |
| Node | 28. FD3/4 são arquivos separados que representam spool e main, FD6 é a sessão original, FD19/20 são o Node e o cliente, FD23/24 são canais MAIN, FD29/30 são as pontas A e FD31 é o pin sintético. |
| Authority MAIN | 0, 1, 2, 23, 24, 25 |
| Witness MAIN | 0, 1, 2, 24, 26, 27 |
| Authority spool | 0, 1, 2, 29, 34, 35 |
| Witness spool | 0, 1, 2, 30, 36, 37 |
| Supervisor separado | 10 antes da tentativa de transferência, incluindo os quatro originais e o pidfd do coordenador. |

Os números internos do Node são diagnóstico desta composição. O FD5 era eventpoll, 7–9 eram pipes, 21 era eventfd, 22 era dispositivo de caracteres e 25 não estava ocupado. O cenário de referência não usa 28, 32 ou 33. Faltam o bootstrap e o loader da release, os pins MAIN e a política revisada para os FDs internos. Não promover este inventário a allowlist.

## Evidências e limites

- [x] `sh tests/linux/run-spool-v5-five-systemd.sh` passou 4/4 em três execuções finais. O cenário `five` exigiu a topologia descrita. Em `duplicate-main`, uma cópia de FD23 em FD28 elevou a contagem para 29. Em `crossed-spool`, o recibo detectou a troca A29/A30 no Node. Em `wrong-pin`, o FD31 apontou para outro arquivo. Cada caso exigiu seu diagnóstico específico e nenhuma transferência.
- [x] `sh -n tests/linux/run-spool-v5-five-systemd.sh` e `node_modules/.bin/biome lint tests/linux/spool-v5-five-systemd.mjs` passaram. SHA-256 do entrypoint Python `1a69f641d6a6cb737e0cf96dcf9e308966b169b7c702ed017295c0d0dfffd8cd`. Manifesto de teste `d3b101c6f413c80a2e3b89c6ed47a40ffadab1d55c74b89699b8c0ddba0e5d24`.
- [x] Imagem local pinada `posta-systemd-fixture:20261202` com systemd PID 1, rede desativada, cgroup privado e fontes somente leitura. O contêiner requer SYS_ADMIN, SYS_PTRACE e seccomp externo sem filtro. A unit do coordenador restringe sockets a AF_UNIX. O Node reportou zero capabilities efetivas e NoNewPrivs.
- [x] **Proteção das duas units.** O driver confirma `ProtectSystem=strict` via systemctl. O coordenador também exige o diretório de dados e o de credenciais montados somente para leitura. As cinco entradas de `LoadCredential=` têm origem em `/etc/posta/five-inputs`, diretório 0700 de root, com arquivos 0400. O systemd instala dois arquivos de configuração e três hashes de fontes MAIN em `$CREDENTIALS_DIRECTORY`. O launcher confere caminho, nomes exatos, proprietário e modos 0500 no diretório e 0400 nos arquivos. O destino não existe antes do provisionamento e desaparece após parar as units.
- [x] **Contraprova de montagem.** Num ensaio mínimo com um marcador sintético e `ProtectSystem=strict`, o diretório de destino ficou vazio e inacessível ao serviço com o tmpfs privado. Habilitar propagação compartilhada apenas no tmpfs descartável de `/run` dentro do contêiner permitiu ao serviço ler o marcador. O shell confere primeiro o tipo tmpfs. A montagem de fontes continua somente leitura. Não há compartilhamento do diretório de credenciais do host.
- [ ] O Node abriu descritores anônimos io_uring que o coletor recusa. A variante de teste bloqueia explicitamente as três chamadas io_uring. Resolver essa diferença antes de afirmar equivalência com outra unit ou kernel.
- [ ] Não há banco em uso. FD3 e FD4 são arquivos regulares sintéticos. O pin FD31 é conferido contra o SHA-256 de um JSON mínimo com storeId, dispositivo e inode de FD3. Não há credencial de autoridade, serviço externo, chamada MAIN, probe, monitor, aplicação Node completa, ACK ou envio. Faltam a seleção própria da release, política estrutural completa, fase pós-fechamento dos B com A vivos, monitor, recusa sob falhas em operação e revisão independente. Sem aceite da story.

## File List

- `tests/linux/run-spool-v5-five-systemd.sh`
- `tests/linux/spool-v5-five-systemd.py`
- `tests/linux/spool-v5-five-systemd.mjs`
- `docs/qa/story-0-2-1-v5-five-systemd-20261215.md`
