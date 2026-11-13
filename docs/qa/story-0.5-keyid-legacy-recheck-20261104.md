# Story 0.5 — Rechecagem independente do keyId legado

- **Data:** 2026-11-04
- **Resultado:** PASS parcial para o cenário específico da [revisão anterior](story-0.5-keyid-legacy-qa-20261104.md); não é aprovação da story nem autorização de integração.
- **Escopo:** SQLite em memória, providers e autoridade de atestado sintéticos. Nenhum dado ou serviço operacional foi acessado.

## Evidências

Criei uma intenção sob `payload.v1/e1`, simulei alterações no ledger e tentei persistir outra intenção de outro tenant. Com guarda de payload ausente e chave ativa na mesma época, guarda ausente e nova época/material, ou guarda existente com época divergente do envelope histórico, o método recusou com `legacy payload key state requires migration`. Em cada recusa, contagens de guards e intenções e contadores de nonce permaneceram iguais. Com guarda íntegra, persistência legítima funcionou.

O teste da implementação também cobre persistência em arquivo temporário e reabertura. O comando `node --test tests/intake-spool-store.test.mjs tests/intake-envelope.test.mjs tests/intake-replay.test.mjs tests/intake-recovery-barrier.test.mjs` terminou **52/52, exit 0, sem skips**.

## Limite pendente

**Achado acionável — ausência de bloqueio global:** quando a guarda histórica de `payload.v1` é removida e a escrita usa um `payload.v2` inteiramente novo, a primitiva ainda retorna `persisted`. O diagnóstico subsequente reporta `verified:false` e `clean:false`. Portanto, a correção protege o ID consultado, mas **não impõe uma barreira global de integridade antes de toda escrita**; não demonstra que spool inconsistente pode ser usado para ACK ou retomada. Avaliar e implementar bloqueio fail-closed de novas gravações perante qualquer vínculo histórico ausente ou incompatível, com verificação serializada, testes em conexões/processos e tratamento de corrupção e erro de leitura. A composição/fencing/reconciliação externa e demais requisitos de 0.5 seguem pendentes. Não se demonstrou que o fluxo normal remova guardas ou que haja exploração por HTTP.

## Hashes dos arquivos revisados

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/spool-store.mjs` | `809ece71abe9a2d55c0ea45e7c2480650ddd67b81de0805e558dc73aa9837eaa` |
| `tests/intake-spool-store.test.mjs` | `cc14cffd1d7cfdbb9ece66593229f132a8a78bfedbb76bfed404d4cd512a1015` |

Um primeiro comando adversarial falhou por consultar um nome incorreto de coluna da fixture; foi corrigido e executado novamente com as asserções acima. Nenhum arquivo de runtime ou dado operacional foi modificado; não houve rede, deploy ou envio.
