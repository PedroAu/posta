# Story 0.5 — Rechecagem independente do diagnóstico

**Data:** 2026-11-04  
**Resultado:** PASS parcial da nomenclatura e dos cenários locais; CONCERNS e NO-GO operacional permanecem.

O diagnóstico agora expõe `presentEnvelopesAuthenticated` e `clean:false`, sem retornar contagens ou o antigo `verified`. Testes de alteração dos campos não autenticados e exclusão de registros registram que o sinal trata exclusivamente os envelopes presentes; snapshot vazio é aceito nessa acepção e não demonstra cobertura nem integridade do ledger. Adulteração de tag, ausência de chave e perda de fence no cenário testado bloqueiam o retorno. A transação fecha e o estado segue incerto.

Callbacks declarados `async` e funções assíncronas vinculadas são recusados antes de execução no cenário testado. Uma função normal pode, porém, iniciar trabalho assíncrono e retornar uma Promise: a operação é rejeitada, mas a continuação não é cancelada. Esse limite é reproduzido no teste e permanece incompatível com alegar isolamento de efeitos, garantia de exclusão global ou prontidão operacional. A composição é experimental e recebe callbacks confiáveis; não há evidência de exploração externa.

Executados os quatro arquivos dirigidos de recovery-barrier, spool-store, envelope e replay: **58/58 passaram**, sem skips. O teste não comprova armazenamento físico, autoridade independente, fencing, checkpoint, completude, contagens, reconciliação no banco principal, ACK ou cutover. Revisão não equivale ao gate da story.

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/recovery-barrier.mjs` | `ff11f46e12af1885fbc70671f7cb4497a6418e7956a993c68cc4ecc5f6b5384b` |
| `server/intake/spool-store.mjs` | `c0f59bf223cbfea72a5c0dad7f4f28307cd9aaf76da1bdcac3048b2151419d3b` |
| `tests/intake-recovery-barrier.test.mjs` | `6e594789574d7e0219514b870ae7800311cfceab39d47ad2e7d2c6b29fcdf42e` |

Nenhum runtime, base operacional, rede ou configuração foi alterado por esta revisão.
