# Story 0.2.1 — revisão QA independente do handoff do par original

**Candidato:** `b77c503b48fbabc49c27b41867bde3d413f9a6fe`, base `1077f62`, em worktree QA isolada. **Decisão:** GO/PASS somente para integrar a contenção local de posse A29/A30 e seus testes. A Story permanece `InProgress`; V5 selecionado, cinco processos, runtime, AC1–6 e release continuam BLOCK.

## Caminhos revisados

`SpoolClosedPeerMonitor.from_original_pair()` reúne `take_supervisor_channels()` e construção do monitor num único `try`; na exceção, fecha os A transferidos e chama `pair.close()`. O receipt original mantém os mesmos objetos de socket e permite `SupervisorSpoolClosedPair.close()` chamar o monitor registrado e tentar fechar os A novamente mesmo depois de `self.endpoints` ser esvaziado. `pair.close()` marca a geração fechada antes dessa chamada, impedindo uso durante o fechamento recíproco; o `close()` aninhado retorna sem recursão. O monitor fecha cada canal independentemente, chama `pair.close()` e preserva o primeiro erro. A primeira falha em A ou B não impede tentar os demais descritores, control/listener e pidfd.

O teste do autor percorre o par real de transporte até `offer`/`ack`/`accepted`, receipt e handoff ao monitor, mas substitui a prova de owner systemd/release por verificador sintético. `from_original_pair` ainda não é chamado por um entrypoint operacional em `scripts/` ou `server/`; o recorte não liga o coletor estrutural ou um perfil de cinco PIDs à release.

## Gates e contraprovas

| Execução | Resultado |
| --- | --- |
| Docker Linux `node:22.23.5-bookworm`, `python3 -B -m unittest tests.spool_closed_handoff_test tests.spool_closed_peer_test tests.posta_supervisor_spool_closed_v5_test tests.spool_closed_inventory_test -q` | 42/42 PASS, zero skips/falhas. Inclui accepted real, handoff único/duplicado, erro no primeiro A, probe/poll e fechamento recíproco. |
| Docker Linux com os quatro módulos acima mais `tests.qa_spool_closed_handoff_review_test` | 45/45 PASS, zero skips/falhas. |
| Contraprovas QA isoladas | 3/3 PASS: falha de construtor após take junto com erro único no primeiro A; falha única de B durante take; falha da chamada `monitor.close()` durante `pair.close()`. Em cada caso, quatro objetos originais ficam com `fileno() == -1`, pidfd recusa `fstat`, e a tentativa de probe posterior ao fechamento do par falha e revoga o monitor. |
| macOS `python3 -B -m unittest tests.qa_spool_closed_handoff_review_test -v` | 3 skips, zero erros; guarda Linux explícita. |
| Hashes dos quatro arquivos centrais e log final Python do autor | Conferem com o relatório do autor. `npm run test:python` do autor: 887 testes, 133 skips, zero falhas. |
| `git diff --check` | Exit 0 nesta revisão. |

O `npm test` do autor terminou com 2.205 PASS, 146 skips e zero falhas, mas iniciou antes do último ajuste Python de `pair.close()`; ele não é apresentado como teste integral dos bytes Python finais. Os 42 testes Linux do autor e os 45 combinados QA foram executados sobre o commit final. A primeira tentativa Python geral do autor, com GID incorreto no diretório `tests/` da worktree, falhou antes da correção local de metadado; o log final passou. Não rodei AWS, produção, concessão, ACK ou envio.

## Limite funcional

A correção fecha a lacuna local de posse e revogação para os objetos do par original nos cenários ensaiados. Ainda faltam launcher/manifest/release V5, população exata de cinco processos sob systemd, cgroup e inventário de todos os FDs por fase, probes pós-exec do par real, policy FD revisada e verificador selecionado. O caso accepted não prova essas propriedades porque a identidade de owner/release é sintética. Permanecem BLOCK `mode(runtime)` positivo, AC1–6, grants, 2xx/ACK, `DeleteMessage`, deploy e envio.

### File List desta revisão QA

- `tests/qa_spool_closed_handoff_review_test.py`
- `docs/qa/story-0-2-1-v5-original-pair-handoff-qa-review-20261204.md`
- `docs/stories/0.2.1.story.md` (somente QA Results)
