# Story 0.2.1 — revisão arquitetural do comparador de inventário

04/12/2026, @architect. Checkpoints `6b117d9` + `132d8014e30dfdccee399a1ac19f3d51c9f033b1`, sobre `6df6eb0`. Referências: [Story 0.2.1](../stories/0.2.1.story.md), [handoff de topologia/FD](../architecture/spool-v5-topology-and-fd-proof-handoff-20261204.md) e [correção do autor](story-0-2-1-v5-inventory-comparator-fix-20261204.md). Código candidato preservado, revisão em worktree isolada.

## Decisão

**GO somente para integração local do helper puro não selecionado e seus testes, apesar do limite I1 abaixo.** As correções de watch fantasma e alias de socket funcionam no modelo de dados declarado. A função não está importada pelo supervisor/launcher/FD6/policy/release, não emite capability e não descobre ou autentica papéis. Pode integrar como componente incompleto, com este limite explícito.

**BLOCK para usar esse schema como verificador vivo de watches, selecionar perfil V5, aceitar AC1–6 ou conceder efeitos operacionais.** O novo contraexemplo I1 demonstra que igualdade do número `tfd` não autentica o objeto observado pelo epoll. GO do helper não significa que o inventário esteja pronto; não converter seu retorno sem exceção em autoridade. O handoff continua exigindo receipt original, objetos vivos, processos/holders/cgroup exatos, snapshots coerentes por fase e probes autenticados. Nada disso foi substituído pelo comparador.

## O que o comparador prova

- Valida listas/dicts/tipos exatos, FD único observado, papel único esperado e cardinalidades iguais. Remove slots fixos antes de associar dinâmicos; cada assinatura dinâmica deve ser única e o multiconjunto restante deve coincidir. A permutação de números é permitida somente mantendo identidade/classe/flags e referências de watch correspondentes. Slot fixo não pode ser consumido por papel dinâmico; duplicação de slot esperado falha na segunda remoção.
- `epollWatchRoles` é resolvido depois da bijeção. Watches devem ter números presentes no conjunto fornecido, não podem apontar ao próprio eventpoll e devem resultar exatamente nos papéis esperados, sem repetição ou alvo fantasma. Trocar dois FDs dinâmicos sem atualizar a referência do watch falha, mesmo conservando cardinalidade e assinaturas.
- Dois sockets observados com mesmo `(device,inode)` falham, inclusive quando a policy nomeia explicitamente ambos os slots ou mistura fixo/dinâmico. Isso é uma regra local à lista fornecida: não prova ausência de cópias em outro processo e não implementa política de aliases para pipes/arquivos/anon_inode.
- `flagsOctal` é uma representação canônica de bits: rejeita zeros iniciais, sinais, prefixo0o, dígito8, espaços/newline, Unicode e tipos alternativos mesmo que os dois lados repitam o mesmo valor inválido. Não verifica, por si, que esses bits vieram do kernel ou são semanticamente admissíveis para um papel; essa admissibilidade pertence à policy pinada e à captura. O coletor diagnóstico atual ainda entrega octal bruto e `syntheticRole`; ele não está ligado ao schema estrito do comparador.
- Duas instâncias anon:eventpoll dinâmicas com `st_ino` genérico/flags iguais são recusadas por ambiguidade, mesmo que sua existência seja legítima no Node. Essa recusa conservadora não autoriza inferir uma allowlist de números fixos nem aprender papéis da primeira execução.

## I1 — número de watch não identifica seu objeto vivo

Contraprova Linux determinística no teste `test_numeric_epoll_watch_schema_does_not_prove_live_target_after_slot_reuse`:

1. Criar socketpair e registrar uma ponta em epoll.
2. Duplicar essa ponta, fechar o FD registrado e ocupar seu número com outro socket.
3. Conferir o fdinfo real: `tfd` conserva o número antigo; `ino` continua sendo o inode da ponta original, preservada pelo outro FD; o slot atual tem inode diferente.
4. Fornecer ao comparador as identidades atuais dos recursos controlados pelo ensaio e apenas o `epollWatchFds` numérico, como seu schema exige. A policy diz que o poll observa o papel do socket novo. **O comparador aceita**, pois o número resolve para esse papel.
5. Enviar um byte ao peer original: epoll relata evento no número reutilizado, enquanto o socket novo não tem dados. Isso confirma que o alvo real é a descrição aberta original, não o recurso atualmente ocupado pelo slot.

O teste passa quando reproduz essa **aceitação insuficiente**, não quando demonstra segurança V5. Os sockets presentes na lista têm identidades distintas; portanto, a regra de alias de socket não elimina esse caso. A lista é o subgrafo controlado do ensaio, não um inventário completo autenticado do processo; acrescentar descritores estáveis não relacionados não corrige a informação perdida no campo de watch.

Esse comportamento corresponde à semântica documentada de epoll: registro e permanência do interesse dependem também da descrição aberta, que pode permanecer viva por duplicatas. [Linux man-pages, epoll(7)](https://www.man7.org/linux/man-pages/man7/epoll.7.html). A documentação de fdinfo mostra `tfd` junto de `ino`/`sdev`; reduzir a linha ao número perde essa evidência. [Documentação do kernel para /proc/fdinfo](https://www.kernel.org/doc/html/v5.9/filesystems/proc.html).

## Menor próximo recorte proposto — sem contrato de release

Proposta restrita para outro candidato não selecionado, a revisar antes de implementar integração runtime:

1. Substituir o array observado de números por registros completos mínimos de watch: `fd`, identidade de device do alvo e `inode` do alvo, derivados de **cada linha tfd do fdinfo do epoll**, não preenchidos consultando o FD numérico atual. O schema revisado deve recusar a forma antiga sem metadados, duplicatas e campos/tipos inválidos; não completar metadados ausentes por suposição.
2. Normalizar `sdev` para o mesmo domínio de device da linha alvo, com conversão explícita testada para a ABI/kernel selecionado — por exemplo, major/minor — e inteiro exato para `ino`. Não presumir que uma string hexadecimal `sdev` pode ser comparada cegamente ao inteiro `st_dev` sem validar a codificação. A regra deve comparar o tuple normalizado do watch ao tuple do recurso observado associado ao papel, além da bijeção existente.
3. Manter `epollWatchRoles` no lado da policy. O número resolve um papel candidato; a identidade do alvo do watch deve coincidir com a identidade desse mesmo papel. No contraexemplo, inode antigo versus inode novo deve falhar, mesmo que ambos os papéis sejam aprovados em outros slots. Não redirecionar silenciosamente o watch ao FD que agora conserva o objeto antigo.
4. Oráculos mínimos: caso Linux acima passa a ser recusado; associação estável e realocação legítima com novo registro coerente passam; watch inexistente, device divergente, inode divergente, metadados omitidos e registros duplicados falham; normalização de device não confunde major/minor. Conservar todos os negativos atuais.

Isso fecha **esse** reuse de slot com identidades diferentes. Não prova identidade de open-file-description em toda classe: `anon_inode` genérico, metadados insuficientes, aliases que compartilham dev/ino e ABA continuam exigindo origem/referências vivas e o modelo por fase do handoff. Onde as observações permitidas não distinguem o objeto necessário, bloquear esse papel/perfil. Máscara de eventos/dados específicos do fdinfo também não são cobertos pelo schema atual; sua política permanece pendente do inventário real. Não há proposta de novo privilégio, ptrace, protocolo de autoridade ou allowlist autogerada.

## Semântica de snapshot e fronteiras restantes

O comparador só coteja dados fornecidos no momento da chamada. Não sabe se a lista cobre todos os FDs, se foi lida sob a identidade correta, se mudou durante coleta/comparação ou se a tabela esperada foi derivada do próprio observado. Inputs devem ser privados/estáveis e a tabela esperada deve ser revisada e ligada à fase/seleção; o helper não torna dois snapshots iguais prova contra ABA. Não captura PID/startTick/InvocationID/cgroup/owner/mount/path/nlink, não resolve receipt de socketpair e não guarda referências vivas. Esses requisitos continuam no verificador estrutural futuro, sem reduzir V2 a subset nem selecionar V5 por este resultado.

## Execução e gates

**13/13 testes Python PASS em Linux, sem skips**, em0,004s de unittest, incluindo7 do autor e6 independentes. O caso de epoll usa socketpairs locais e fdinfo do próprio processo, sem host produtivo ou rede externa. [Log versionado](story-0-2-1-v5-inventory-architecture-linux-20261204.log).

```sh
docker run --rm --init --network none --pids-limit 64 \
  -v /private/tmp/posta-v5-fd-comparator-architect-review-20261204:/workspace:ro \
  -w /workspace node:22.23.5-bookworm python3 -B -m unittest \
  tests.spool_closed_inventory_test tests.architect_spool_closed_inventory_test -v
```

Gates independentes concluídos: `npm run lint` PASS (seis infos preexistentes, zero erros), `npm run typecheck` PASS, `npm run build` PASS, `npm test` PASS (2.320 testes: 2.199 PASS, 121 skips, zero falhas, 250,58s) e `git diff --check` PASS. Logs locais `/tmp/posta-v5-fd-comparator-architect-{lint,typecheck,build,full}.log`. A suíte npm não executa os testes Python e não os substitui. A suíte Python integral não foi repetida nesta revisão; o comando dirigido Linux acima reproduz os13 casos pertinentes. O teste que expõe I1 não é prova de prontidão.

## File List

- `tests/architect_spool_closed_inventory_test.py` — seis contraprovas independentes.
- `docs/qa/story-0-2-1-v5-inventory-architecture-review-20261204.md` — decisão, I1 e proposta restrita.
- `docs/qa/story-0-2-1-v5-inventory-architecture-linux-20261204.log` — execução13/13.
- `docs/stories/0.2.1.story.md` — vínculo/checklist e limites, sem promoção de status/AC.

Nenhuma alteração no módulo candidato, integração/main, AWS, policy, seleção, grant, ACK ou envio.
