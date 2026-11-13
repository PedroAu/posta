# Story 0.5 — diagnóstico conservador de incerteza do spool

**Estado:** correção parcial local; revisão independente pendente. O núcleo não está integrado a HTTP, worker ou barreira de envio.

## Mudança

`status().clean` retorna sempre `false` na primitiva incompleta. Uma falha de commit pode deixar no disco o mesmo estado de uma operação que nunca aconteceu; não é possível provar ausência de evento perdido apenas pela integridade dos envelopes ou pela ausência de quarentena. Assim, a reabertura ou outra instância nunca recebem um sinal de cutover limpo por acidente.

`inspectIntegrity()` faz uma varredura diagnóstica em uma transação SQLite `BEGIN IMMEDIATE`: autentica todos os envelopes com a chave histórica e seu AAD, conta pendentes, quarentenas e conflitos, e retorna `verified: false` em indisponibilidade de chave, corrupção, lock ou erro de leitura/commit. Mesmo com `verified: true` e contagens zero, `clean` permanece `false`. Nenhum payload, chave, token ou exceção de provedor é incluído na resposta.

## Testes locais

- `node --test tests/intake-spool-store.test.mjs tests/intake-replay.test.mjs`: **27/27 PASS**.
- `npm run lint` e `npm run typecheck`: **PASS**.
- Testes incluem falha de escrita sem linha persistida, outra conexão e processo após reinício, falha de persistir quarentena e envelope corrompido, chave indisponível, pendências e lock concorrente.
- `server/intake/spool-store.mjs`: SHA-256 `8cf3ea2e57d06d51f990355f258bdb365262c7518e42de7042625a9252d4d21d`.
- `tests/intake-spool-store.test.mjs`: SHA-256 `7bb0a1bda1ef56e2d019995acb06c026176b58400bf9bfd1431e1153cef28d30`.

## Limites

Não há checkpoint durável de reconciliação nem verificador externo de fencing. O diagnóstico não comprova ausência de solicitações não persistidas, isolamento de processos não cooperantes, consistência do banco principal, recuperação de chave, estado após perda física de energia ou sincronização com a barreira de transmissão. O resultado `verified` descreve apenas os envelopes observados na transação; nunca autoriza `ACK` externo, limpeza ou retomada. A primitiva ainda pode aceitar novas gravações por uma instância reiniciada: a integração deve permanecer bloqueada até existir uma barreira de recuperação e atestação revisada que controle também essa admissão. Não se alterou a base operacional, ambiente, provedor ou envio.
