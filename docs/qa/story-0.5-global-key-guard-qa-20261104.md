# Story 0.5 — Revisão independente da guarda histórica global

- **Data:** 2026-11-04
- **Resultado:** PASS parcial para bloquear ausência ou época divergente de guarda histórica no instante da consulta; CONCERNS para integridade criptográfica e concorrência posteriores. Não é gate de conclusão da story.
- **Escopo:** banco SQLite em memória e banco temporário, chave/atestado/lock sintéticos; sem dados ou serviços operacionais.

## Evidências

Criei uma intenção com `payload.v1/e1` e configurei nova escrita em `payload.v2/e2`. Quando removi a guarda antiga ou alterei sua época, a nova gravação foi recusada com `legacy payload key state requires migration`; guards, quantidade de intenções e contadores de nonce permaneceram iguais. Com os vínculos íntegros, a rotação legítima foi persistida e o diagnóstico verificou os envelopes.

Durante a consulta histórica, uma segunda conexão em subprocesso tentou `BEGIN IMMEDIATE` e apagar a guarda, com timeout zero. A tentativa falhou com `ERR_SQLITE_ERROR`, e o processo principal concluiu com integridade verificada. Isso demonstra exclusão SQLite durante a transação testada, não fencing de processo nem exclusão depois do commit.

Os testes dirigidos `node --test tests/intake-spool-store.test.mjs tests/intake-envelope.test.mjs tests/intake-replay.test.mjs tests/intake-recovery-barrier.test.mjs` passaram **52/52, exit 0, sem skips**.

## Limites e achados

1. **Verificador histórico adulterado:** alterei os 32 bytes do `verifier` da guarda antiga preservando ID e época; a nova intenção `payload.v2` retornou `persisted`. O diagnóstico posterior retornou `verified:false, clean:false`. A consulta verifica a existência do vínculo, não autentica material histórico ou envelope. Avaliar validação global autenticada na reconciliação e bloqueio da admissão quando a integridade não puder ser demonstrada; o custo e a serialização devem fazer parte do contrato.
2. **Alteração depois da transação:** em fixture, um callback de lock manipulado removeu a guarda antiga após o commit de `assertMaterialKeys` e antes da inserção da nova intenção. Houve `persisted` e o diagnóstico retornou `verified:false, clean:false`. Este é um escritor não cooperante simulado, não uma demonstração de acesso HTTP ou de violação pelo fluxo cooperativo normal. A exclusão deve abranger a janela completa e depender de autoridade e isolamento do host reais; o lock fake não constitui essa prova.

Ambos os resultados reforçam os limites já documentados: a rotina não é uma barreira global de recuperação, `clean` não autoriza cutover, e o uso operacional continua bloqueado até composição, fencing e reconciliação comprovados. Não se demonstrou que o fluxo normal corrompa ou remova guards.

## Hashes revisados

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/spool-store.mjs` | `042f9800fa9d05688ac089bb8affb22fec891e5c8c216f836c64ce179627e1ad` |
| `tests/intake-spool-store.test.mjs` | `b9214d6e32ed9041074ecc99053f055b6fb1b43ebc8ddbf44a2ba05820516a13` |

Não alterei runtime ou dados operacionais; não houve rede, deploy ou envio.
