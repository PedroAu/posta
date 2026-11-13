# Story 0.5 — reforço parcial da verificação de fencing

Em 2026-11-04, a primitiva passou a verificar novamente a autoridade antes de devolver sucesso após a operação. Ela também fornece `assertFence()` válido somente durante a tentativa, para permitir a uma futura integração verificar a autoridade em fronteiras de commit. O teste sintético demonstra rollback quando o chamador o utiliza antes de um commit e o fencing muda; outro demonstra que revogação durante a operação impede resultado de sucesso e invalida a capacidade ao sair.

Essas verificações não provam que o lock foi mantido continuamente, nem desfazem um commit anterior à detecção de perda. O verificador e o lock são callbacks de teste, não uma autoridade independente. `spool-store.mjs` e `replay.mjs` ainda não usam `assertFence` e continuam acessíveis sem barreira. A conexão SQLite também pode ser usada diretamente pelo código de composição. O checkpoint com geração e high-water, confirmação externa, isolamento de escritores, integração de todos os caminhos, reconciliação e saída de manutenção continuam pendentes. `clean` permanece falso; nenhum cutover é autorizado. Não foram executados testes de concorrência ou crash adicionais nesta mudança.

Validações locais com fixtures: teste dirigido 8/8, `npm run lint` exit 0, `npm run typecheck` exit 0, `npm test` 213/213 exit 0 e `npm run build` exit 0. Esses resultados não demonstram propriedade operacional ou integração externa.

SHA-256 dos arquivos testados:

- `server/intake/recovery-barrier.mjs`: `72ab2f440e5ac8e1b2c4d451aa6339c93df7d2649707a298ae8a6a1307381f55`
- `tests/intake-recovery-barrier.test.mjs`: `4f2ca4fa11ed6dba07cd34cbcad5c2b2be2979e365f70544d038c8809061a710`
