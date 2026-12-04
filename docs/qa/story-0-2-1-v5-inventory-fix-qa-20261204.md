# Story 0.2.1 — re-review QA do comparador FD `132d801`

**Decisão de 04/12/2026.** Revi o patch `132d8014e30dfdccee399a1ac19f3d51c9f033b1` sobre `6b117d9` e as contraprovas do parecer QA `99653e4`. **GO para integrar somente a primitiva corrigida e os testes como código local não selecionado. BLOCK para conectá-la a policy/verificador/release V5, selecionar o perfil, aceitar AC1–6 ou habilitar grants e efeitos operacionais.** Esta revisão não promove o `Ready` restrito da Story 0.2.1.

## Contraprovas e regressões reproduzidas

| Caso | Resultado em `132d801` |
| --- | --- |
| Epoll FD11 observa FD99 ausente do snapshot, inclusive quando a tabela esperada cita papel fantasma | REJECT |
| Socket FD29 fixo e FD40 dinâmico compartilham `(device,inode)` | REJECT (`socket endpoint alias`) |
| Watch do papel dinâmico aponta FD40; papel muda para FD41 e watch muda para 41 | ACCEPT nos dois snapshots |
| Papel move para 41, mas watch ainda cita FD40 | REJECT |
| `flagsOctal='02'` observado ou esperado | REJECT nos dois lados |
| Schema esperado contém `epollWatchFds` extra ou omite `epollWatchRoles` | REJECT nos dois casos |

Executei os seis grupos acima em harness Python independente dos testes do commit, com nove casos e asserções de aceite/recusa. `python3 -B -m unittest tests.spool_closed_inventory_test -v` passou **7/7**; inclui novos negativos para watch ausente, papel não aprovado, auto-watch, duplicata, alias fixo↔dinâmico e slot dinâmico 40→41. A associação é feita depois de consumir slots fixos e casar papéis dinâmicos por assinatura; watches são convertidos de FD observado para papel aprovado do mesmo inventário. Quantidade exata, role duplicada e assinatura dinâmica ambígua continuam fechadas.

## Limites preservados

O schema esperado agora exige `epollWatchRoles`, nomes ASCII identificadores únicos e ordenados; o observado mantém `epollWatchFds` numéricos únicos e ordenados. O comparador exige octal canônico: um coletor futuro terá de normalizar o `flags` de `fdinfo` e ordenar watches antes de chamar a função. Essa normalização, o snapshot e a tabela por fase ainda não existem no caminho selecionado. A recusa de alias cobre sockets com o mesmo `(device,inode)` **dentro de um snapshot**; não prova proveniência do `socketpair`, peer, holders em outros processos, aliases de SQLite/pipes, mount/owner/mode/nlink, identidade de cgroup ou continuidade/ABA entre capturas.

`git grep` encontrou chamadas de `compare_exact_inventory` somente nos testes; não há uso no supervisor, launcher, FD6, release ou policy. A primitiva não substitui a prova do [handoff de topologia](../architecture/spool-v5-topology-and-fd-proof-handoff-20261204.md): bundle/argv V5 pinados, cinco processos reais, inventário completo por fase, pares originais, monitor/probes, matcher integrado e negativos sob systemd. Não houve AWS, banco real, grant, ACK, `2xx`, `DeleteMessage` ou envio.

## Gates e rastreabilidade

- Testes Python dirigidos do patch: **7/7 PASS**; harness independente: **9/9 oráculos esperados**.
- `npm run lint`: PASS, seis infos e zero erros; `npm run typecheck`: PASS; `npm run build`: PASS; `git diff --check`: PASS.
- `npm test` e `npm run test:python` completos não foram repetidos nesta QA; o relatório do autor registra, respectivamente, 2.320/2.199 PASS/121 skips/zero falhas e 852/108 skips/zero falhas com GID local de `tests/` compatível. Esses totais são evidência do autor, não reprodução independente.

**File List deste parecer:** este relatório e `docs/stories/0.2.1.story.md`. Nenhuma fonte operacional, policy ou release foi alterada nesta revisão.
