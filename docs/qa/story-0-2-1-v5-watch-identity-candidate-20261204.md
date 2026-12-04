# Story 0.2.1 — candidato local de identidade dos watches epoll

04/12/2026, @dev. Este recorte responde apenas ao finding I1 da [revisão arquitetural](story-0-2-1-v5-inventory-architecture-review-20261204.md). O helper permanece puro e sem chamada no supervisor, launcher, FD6, policy ou release V5. A Story 0.2.1 permanece `Ready` somente para desenvolvimento local; a mãe 0.2 segue `Draft/NO-GO`.

## Mudança e oráculos

`compare_exact_inventory` exige agora `epollWatchTargets` no observado, cada registro com **exatamente** `fd`, `device` e `inode` inteiros não negativos. O campo `device` deve chegar normalizado para o mesmo domínio do `device` do FD observado. O helper não lê `/proc` nem executa a normalização: seu chamador futuro precisa extrair `sdev`/`ino` de **cada linha tfd** do fdinfo do epoll, validar a ABI selecionada e produzir um snapshot completo e autenticado. O schema antigo `epollWatchFds` é recusado, sem preenchimento por FD numérico atual ou fallback. `epollWatchRoles` na policy permanece.

Depois da associação fixa/dinâmica, cada watch deve apontar a FD presente e distinta do próprio epoll, coincidir em `(device,inode)` com o papel associado e reproduzir exatamente os papéis esperados. Registro omitido, parcial, extra, tipo alternativo, duplicata, ordem incorreta, alvo fantasma, device/inode divergente e alias de socket são recusados. O negativo Linux I1 foi invertido: a linha fdinfo mantém o inode do objeto antigo após reutilização do número; a comparação agora recusa o socket novo. Uma associação estável lida de fdinfo passa. O teste de FD dinâmico 40→41 com watch atualizado continua positivo.

Nos ensaios Linux, a conversão explícita usada **somente nos testes** para `sdev` hexadecimal foi `K=int(sdev,16); device=os.makedev(K>>20, K&0xfffff)`, com round-trip e comparação a `fstat` no mesmo ambiente. O contrato de ABI da coleta produtiva é decisão arquitetural separada; esta mudança não adiciona normalizador ou coletor ao produto. O [diagnóstico antigo](../stories/0.2.1.story.md) ainda emite `epollWatchFds` e não é conectado ao comparador.

**15/15 testes dirigidos PASS em Linux/Node 22 com rede desativada**, incluindo 8 do helper, 7 arquiteturais, caso real estável e o caso real de reutilização. No macOS, 13 passam e dois casos reais Linux são ignorados. Log local `/tmp/posta-v5-watch-identity-linux-20261204.log`, SHA-256 `760eaeee51ee1a751e23c6f3248555a7163a34ed4974b9218dcd6c0d401fbb3c`.

## Gates e limites

`npm run lint`, `npm run typecheck` e `npm run build` passaram. `npm test` passou: 2.333 testes, 2.202 PASS, 131 skips, zero falhas, log SHA-256 `afe3cafe99664151920a4defaf683f6cee770322016804376f8f4859501ee85f`. A suíte Python completa passou: 860 testes, 110 skips e zero falhas, log SHA-256 `c59d939015bffb0936479072406fe349f84bfc42abf1d4e055d57725dbf7bf57`, com `TMPDIR` privado curto. `git diff --check` passou. As primeiras tentativas de gates no worktree novo começaram antes do vínculo local `node_modules`; lint/typecheck/build saíram 127 e Node/Python registraram módulos ausentes. O vínculo local para o `node_modules` já existente do checkout principal não é versionado; todos os gates foram repetidos com essa dependência disponível. O GID local de `tests/` foi ajustado para o GID efetivo apenas como metadado do worktree, sem diff.

Hashes SHA-256 dos bytes candidatos: `scripts/posta_supervisor_spool_closed_inventory.py` `1f622674153e7293db6875c9adafe9dc680770a30a6ba5492693a6d40664b3de`; `tests/spool_closed_inventory_test.py` `acb2261e9c9c4acc0f0e638bd18a4c8efae160fcfe0a0cd890aaf9117bbab0ea`; `tests/architect_spool_closed_inventory_test.py` `2a9a2e5914b1dd084c467079ed12d256e7d2b129d1792896b8b6d41730edfa14`.

Este helper recebe uma lista fornecida pelo chamador; não prova captura integral, provenance de `sdev`, identidade de open-file-description/anon_inode, ausência de ABA, UID/cgroup, cinco processos, pares originais, continuidade entre snapshots nem policy por fase. Não seleciona V5, não cria grants, não altera ACK, `DeleteMessage`, envio ou AWS. O recorte requer re-review @architect/@qa antes de qualquer integração; AC1–6 continuam bloqueados.

## File List

- `scripts/posta_supervisor_spool_closed_inventory.py`
- `tests/spool_closed_inventory_test.py`
- `tests/architect_spool_closed_inventory_test.py` — oráculos arquiteturais atualizados para o novo schema e negativo I1
- `docs/stories/0.2.1.story.md`
- `docs/qa/story-0-2-1-v5-watch-identity-candidate-20261204.md`
