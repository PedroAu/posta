# Story 0.5 — Rechecagem de material histórico

- **Data:** 2026-11-04
- **Resultado:** PASS parcial dos cenários de material e janela específica apontados no [parecer anterior](story-0.5-global-key-guard-qa-20261104.md). Não é gate da story ou liberação operacional.
- **Escopo:** bancos SQLite em memória e testes existentes com diretórios temporários, dependências e lock sintéticos; sem dados ou serviços operacionais.

## Verificação independente

Após uma intenção `payload.v1/e1`, tentei gravar outra com `payload.v2/e2`. Guarda ausente ou de época diferente foi recusada; adulteração do verificador histórico ou indisponibilidade da chave antiga foi recusada com `historical key integrity unavailable`. Nessas quatro situações, as contagens de intenções e guards e os contadores de nonce não mudaram.

Ao simular remoção da guarda antiga no callback do lock, após a validação inicial, a segunda tentativa retornou `spool requires reconciliation` sem criar outra intenção. A validação inicial pode ter criado a guarda da chave nova antes da adulteração; não se afirma ausência de qualquer mutação nesse caso. Os testes da implementação também cobrem remoção depois da segunda conferência e verificam que o nonce reservado não é reutilizado.

O comando `node --test tests/intake-spool-store.test.mjs tests/intake-envelope.test.mjs tests/intake-replay.test.mjs tests/intake-recovery-barrier.test.mjs` terminou **55/55, exit 0, sem skips**. Essas provas locais não estabelecem fencing do host, confiabilidade da autoridade nem resistência a escritores externos.

## Limite observado

Adulterei a tag de um envelope histórico mantendo sua guarda e chave corretas. A nova intenção distinta ainda retornou `persisted`; `inspectIntegrity()` em seguida retornou `verified:false, clean:false`. A rotina examinada verifica bindings de chave, e seu comentário declara que ela não autentica todos os envelopes. A composição de recuperação deve autenticar o conjunto necessário e bloquear ACK/cutover se a integridade não puder ser comprovada. O teste não demonstra adulteração pelo fluxo normal nem acesso externo.

## Hashes revisados

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/spool-store.mjs` | `e842ba44efd39339af96bb319f5e01daed2e802d713547cc9d854d44b4fdef17` |
| `tests/intake-spool-store.test.mjs` | `3597d1290066570c88566eec14c1c242cc91148659e4833e5cbacc66556e4270` |

Não houve alteração de runtime, dados operacionais, rede, deploy ou envio.
