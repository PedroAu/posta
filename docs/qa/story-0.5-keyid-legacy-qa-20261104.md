# Story 0.5 — Revisão independente de unicidade de keyId

- **Data:** 2026-11-04
- **Resultado:** FAIL parcial para a recuperação de estado legado/incompleto; não é gate de conclusão da story.
- **Escopo:** primitivas locais e SQLite em memória, chaves e atestação sintéticas. Não há receptor ou autoridade externa operacional testados.

## Achado HIGH — ausência de guarda histórica em outra época não bloqueia novo vínculo

Em `assertMaterialKeys`, a proteção para intenções legadas sem guarda consulta o `key_id` **e** a época atual. Uma intenção histórica sob o mesmo ID em outra época, cuja guarda de payload esteja ausente, não satisfaz a consulta. A função aceita registrar novo material e época sob o mesmo ID, apesar da regra de imutabilidade da ADR-011.

Reprodução isolada: criei uma intenção `payload.v1/e1` com material A e guarda dedup válida; removi apenas a guarda de payload para simular estado incompleto ou legado, preservando a intenção; configurei o provider falso para `payload.v1/e2` com material B e initializei sua época de nonce; outra intenção retornou `persisted`. A tabela de guards passou a registrar `payload.v1/e2`, e a leitura da primeira intenção retornou `key unavailable`. A remoção foi uma manipulação explícita da fixture: este teste **não demonstra** que o fluxo normal cause essa perda nem comprova exposição HTTP.

**Recomendação:** quando não houver guarda correspondente, verificar qualquer intenção histórica da instalação com aquele `keyId`, independentemente da época; rejeitar e exigir recuperação explícita, sem escolher um material automaticamente. Acrescentar regressões para estado legado/incompleto, outra época/material, reabertura e ausência de mutação após a rejeição. Avaliar a integridade de todos os vínculos históricos antes de autorizar recuperação real.

## Controles e limites

- O caso anterior com guardas íntegras agora recusa reutilização do ID em outra época, inclusive entre tenants e processos concorrentes; o índice único é verificado na abertura.
- Os testes dirigidos executados foram `node --test tests/intake-spool-store.test.mjs tests/intake-envelope.test.mjs tests/intake-replay.test.mjs tests/intake-recovery-barrier.test.mjs`: **51/51, exit 0, sem skips**. A reprodução acima cobre um estado que os testes existentes não cobriam.
- A prova usa atestador e lock falsos; não comprova autoridade externa, integridade física do spool, proteção contra restore ou isolamento de processos não cooperantes. A primitiva permanece desconectada da operação e `clean` não libera cutover.
- Não houve alteração de código de produção, dados operacionais, deploy, envio ou uso de rede.

## Proveniência dos arquivos revisados

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/spool-store.mjs` | `63a58cd8e0fbd472142f4553dbb6a0bf6b1c0498539b408c4b8f8d852379559a` |
| `server/intake/envelope.mjs` | `9eb48c6744a3584844621c236bb07f5e2fc7ace212b9ebed63c42789fb4e1189` |
| `tests/intake-spool-store.test.mjs` | `cda5e532561af6634cb642ea6019992663170a4f1aef546e5c1c9b7e52e4de8e` |

Após alteração dos arquivos, reexecutar testes e revisão para os novos hashes.
