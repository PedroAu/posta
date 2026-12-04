# Story 0.2.1 — correção candidata do comparador FD não selecionado

Correção de @dev em 04/12/2026 para os dois contraexemplos do parecer QA `99653e4`. Esta nota não é veredito QA. O módulo continua sem chamada no supervisor, FD6, launcher, policy ou release; nenhuma composição V5 foi selecionada.

O schema observado mantém `epollWatchFds` como números retornados pela fotografia. O schema esperado agora usa `epollWatchRoles`, nomes de papéis do mesmo inventário. Depois de associar todos os FDs fixos e dinâmicos a papéis únicos, o comparador exige que cada watch exista no snapshot, não seja o próprio FD epoll e corresponda exatamente à lista de papéis esperada. A mudança permite que um FD dinâmico mude de número junto com o watch, sem aprender um papel novo. Um watch ausente ou papel não aprovado falha fechado.

O comparador também recusa dois FDs `socket` observados com o mesmo `(device,inode)`, inclusive um slot fixo e outro dinâmico. Esta regra cobre o alias de endpoint reproduzido por QA; se uma futura release precisar de outra relação de cópias, ela exige decisão de policy e prova próprias antes de seleção. Outras classes ainda não recebem prova de ausência de aliases físicos.

Oráculos dirigidos em `tests/spool_closed_inventory_test.py`: watch fantasma FD99; nome de papel sem alvo; alias de socket FD29/FD40; FD dinâmico 40→41 com watch atualizado e recusa do número antigo; além dos negativos prévios de contagem, schema, inode, flags, classe e multiplicidade. `python3 -m unittest tests.spool_closed_inventory_test -v`: 7/7 PASS. Gates: `npm run lint`, `npm run typecheck`, `npm run build` PASS; `npm test` 2.320 testes, 2.199 PASS, 121 skips, zero falhas; `npm run test:python` 852 testes, 108 skips, zero falhas, com GID local `tests/` compatível. A revisão independente da correção ainda está pendente.

Mesmo que a comparação passe, ela só coteja dados já fornecidos. Não captura `/proc`, não autentica fdinfo, peer, processo, cgroup, fonte, pin, continuidade entre snapshots ou a release de cinco processos. O contrato de @architect exige essas provas, uma tabela de papéis por fase congelada e adversariais Linux antes de ligar o comparador e rever AC1–6. Nenhum grant spool, ACK, `2xx`, `DeleteMessage`, AWS ou envio decorre deste patch.

O coletor futuro deve normalizar os bits octais de `fdinfo` antes de montar as linhas: a comparação exige forma canônica e recusa `02` mesmo se os dois lados a repetirem. Nenhum coletor ou policy foi conectado nesta correção.

File List: `scripts/posta_supervisor_spool_closed_inventory.py`, `tests/spool_closed_inventory_test.py`, `docs/stories/0.2.1.story.md`, este relatório.
