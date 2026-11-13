# Story 1.1 — Rechecagem do modelo de reconciliação

- **Data:** 05/11/2026
- **Resultado:** PASS parcial para o achado anterior de identidade; FAIL parcial para expiração da sessão. Não é gate da story.
- **Escopo:** SQLite em memória e fixtures de teste, sem dados operacionais, rede ou provider.

## Achado: relógio fornecido pela ação permite usar sessão expirada

O helper recebe `now` do próprio objeto de entrada da operação. Em reprodução independente, uma sessão do proprietário sintético com expiração `999` foi corretamente recusada com `now:1000`; a mesma sessão com `now:0` retornou `reconciled` e removeu o lease. A injeção de tempo é útil em teste, mas deve ser fixada pela composição confiável do helper, não controlada pelos parâmetros da ação. Acrescentar regressão para tentativa de sobrescrever `now` na operação e clock inválido. O caso é exclusivo da fixture e não demonstra endpoint ou exploração operacional.

## Achado anterior e limites

O teste anterior de tenant estrangeiro passando o próprio email não se repete quando a composição é fixada com `ownerUserId` e `tenantId` corretos: o input da ação não altera essa identidade. Os 2/2 testes dirigidos passaram, incluindo usuário da mesma organização, usuário de outra organização, sessão expirada no relógio fornecido, transação, concorrência via conexões e reaparecimento de lease.

A fábrica continua exposta no helper de teste: não constitui composição privada ou identidade operacional; `verifyFixture` é callback fake do chamador e não prova identidade, autoridade ou fencing. O modelo não valida efeitos de job ou chamadas em voo. Não usar os resultados como liberação de manutenção.

## Hashes dos bytes revisados

- `tests/helpers/maintenance-reconcile-prototype.mjs`: `b13e9e0d4c38b70642c1973f3a6e96536d4c3b1181bf29d7baf8fa120622bc7d`.
- `tests/maintenance-reconcile-prototype.test.mjs`: `103714d953e7a61d9726a64dd98faa1421d9b13fedb5736f89816c0966ed01a5`.
