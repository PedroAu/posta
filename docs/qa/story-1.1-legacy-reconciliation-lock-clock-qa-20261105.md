# Story 1.1 — QA independente do relógio após lock

- **Data:** 05/11/2026
- **Resultado:** PASS parcial para leitura de relógio após obtenção do lock de escrita na fixture; não é gate da story.
- **Escopo:** SQLite em memória, banco temporário e processo local de teste; sem produção ou rede.

`node --test tests/maintenance-reconcile-prototype.test.mjs` passou **3/3, exit 0**. O novo teste segura `BEGIN IMMEDIATE` em outro processo, inicia a reconciliação enquanto o lock está preso e muda o resultado do relógio da fixture antes de liberar o lock. A sessão então expirada é recusada, o lease permanece e nenhuma auditoria é gravada. O tempo é controlado por marcador sintético; não é medição de relógio real de produção.

Uma verificação independente em `:memory:` confirmou que o callback de relógio é executado com `db.isTransaction === true`, que sessão com expiração igual ao instante é recusada e que rollback encerra a transação sem remover o lease ou criar auditoria. Esses testes exercitam a espera de lock SQLite e ordem local; não comprovam fonte de tempo confiável, autorização do operador real, fencing externo, comportamento de processo antigo ou ausência de expiração após a checagem e antes do commit. A reconciliação continua exclusivamente sintética.

## Hashes

- `tests/helpers/maintenance-reconcile-prototype.mjs`: `fcd6f92d322b3b0ab168df0f9e70b139ed361f03ff1c5e4f8193c31af584cb33`.
- `tests/maintenance-reconcile-prototype.test.mjs`: `66f4a337410845ba12abb4701a781313fc73e380b1116f7fc4014ccad555bbf1`.
