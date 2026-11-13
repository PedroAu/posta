# Story 0.5 — Revisão parcial da vinculação de chaves

- **Data:** 2026-11-04
- **Resultado:** FAIL para o contrato de identidade de chave; não é gate formal de conclusão.
- **Escopo:** primitivas locais, fixtures SQLite em memória e em diretórios temporários, providers e atestadores sintéticos. Nenhuma integração de produção foi verificada.

## Achado HIGH — `keyId` reutilizado com outro material em outra época

A [ADR-011 §41](../architecture/decisions/ADR-011-spool-core-contract.md) define `keyId` único e imutável no namespace `(installationId, purpose, keyId)`; reatribuição a material diferente deve falhar. Em `server/intake/spool-store.mjs`, a chave primária e a busca de `intake_material_guards` incluem também `epoch_id`. Assim, a ausência de coincidência na época permite registrar outro compromisso sob o mesmo `keyId`.

**Reprodução:** em SQLite `:memory:`, inicializei duas épocas sintéticas de payload. Um provider fake retornou `payload.v1/e1` com material A e depois `payload.v1/e2` com material B; um atestador fake confirmou os compromissos. A primeira e a segunda persistências retornaram `persisted`, e a tabela de guards continha simultaneamente `(payload, payload.v1, e1)` e `(payload, payload.v1, e2)`.

O teste demonstra que o núcleo não aplica a unicidade definida no contrato mesmo quando a autoridade injetada se comporta de forma permissiva. **Não demonstra exploração por HTTP nem que um verificador externo real aceitaria uma prova inválida.** Não existe autoridade operacional integrada neste escopo.

**Correção recomendada:** impor unicidade de `keyId` por instalação e propósito independentemente de época, verificar no mesmo `BEGIN IMMEDIATE` e falhar fechado para registros existentes incompatíveis, sem atualizar o ledger silenciosamente. Acrescentar regressões para mudança de material e época sob mesmo ID, entre tenants, após reabertura e sob concorrência; preservar rotação legítima com ID/material/época novos e leitura histórica. A migração de qualquer esquema já persistido deve ser explícita e testada.

## Resultado dos controles examinados

- A correção anterior rejeita chave dedup e payload idênticas no mesmo store e exige que o retorno do verificador contenha o compromisso exato.
- Mudança de material sob o mesmo ID **e mesma época** é recusada; testes cobrem reabertura, tenants e material incorreto em leitura.
- A rotação de payload com ID, época e material novos preserva a leitura histórica no teste existente.
- O compromisso é um HMAC do material por instalação, e a autoridade externa injetada deve vinculá-lo a uma prova; os testes com fakes não comprovam autoridade real, anti-replay ou segurança do provisionamento.
- A proteção de reuso entre instalações depende do atestador externo: os guards e compromissos locais são escopados por instalação. Este limite está de acordo com a necessidade de uma autoridade externa descrita na ADR, mas não foi operacionalmente comprovado.
- A implementação continua parcial: conexão SQLite e lock/verificador são injetados por chamador confiável, não há façade/fencing obrigatório ou checkpoint operacional; `status().clean` permanece falso. Não se deve integrar esta primitiva a receptor/ACK ou cutover com base neste parecer.

## Testes e proveniência

`node --test tests/intake-spool-store.test.mjs tests/intake-envelope.test.mjs tests/intake-replay.test.mjs tests/intake-recovery-barrier.test.mjs` terminou **47/47, exit 0, sem skips**. A reprodução independente acima mostrou a lacuna fora desses testes. O repositório não tem commit-base; os hashes vinculam o parecer aos arquivos inspecionados:

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/spool-store.mjs` | `cb76e1f6dbc3b78743a9adf02faad367b3111fc2db076024b94f1ac53be8572d` |
| `server/intake/envelope.mjs` | `9eb48c6744a3584844621c236bb07f5e2fc7ace212b9ebed63c42789fb4e1189` |
| `tests/intake-spool-store.test.mjs` | `479fb7f74f0245f786d3d4e97c44be5132ced0e7b4e669b99f8bfeb747fa8d35` |

Nenhum arquivo de runtime, story, ambiente ou dado operacional foi alterado; não houve rede, deploy ou envio. Após qualquer correção, reexecutar os testes e revisar os novos hashes.
