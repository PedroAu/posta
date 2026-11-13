# Story 1.1 — revisão independente do escopo HTTP no SES V2

- **Data:** 2026-11-05
- **Resultado:** CONCERNS para futura integração, por escopo HTTP e sessão não vinculados pela capability, e ciclo de vida da requisição não observado.
- **Escopo:** módulo V2 ainda não integrado, dados sintéticos e SQLite temporário; sem envio e sem acesso a dados operacionais.

## Reprodução

Em fixture até schema 0004, criei contato sintético do proprietário e sessão distinta para outro usuário. Chamei `acquire('http', scope)` com objeto `scope` contendo `aborted:true`, `destroyed:true` e cookie do outro usuário. Fornecendo separadamente à `claimSesTest` o token da sessão válida do proprietário, o módulo aceitou o claim e `markStarted`; permaneceu uma tentativa `prepared`. O transporte fake não recebeu chamadas.

O método compara apenas identidade do objeto scope; não extrai, captura nem associa a sessão validada à requisição, e não verifica suas propriedades ou ciclo de vida. Portanto, a garantia de que o token pertence à mesma requisição e de que não haverá início após aborto depende inteiramente do chamador futuro. O exemplo invocou diretamente uma interface interna; **não demonstra exploração HTTP, acesso indevido por usuário externo, envio ou efeito em produção**. `server/app.mjs` ainda usa o caminho legado, não esta API.

Antes de integrar, a composição precisa garantir vínculo não forjável entre sessão autenticada, tenant e capability gerada pela própria admissão, sem aceitar token de sessão por corpo ou autoridade fornecida pelo cliente; também precisa definir e testar comportamento de encerramento/aborto e handlers em voo. Não assumir que verificar flags ou cancelar uma Promise detenha uma chamada externa já iniciada; manter fencing e resultado incerto conforme ADR-016.

## Demais verificações e limites

`node --test tests/maintenance-v2.test.mjs` passou **12/12**, exit 0, incluindo sessão estrangeira, sessão revogada, supressão, alteração do HTML, rollback de insert e crash de processo no claim worker. Os testes não cobrem um scope encerrado com token separado nem o vínculo garantido pelo futuro middleware. O teste não comprova isolamento de host, autoridade/fencing, disponibilidade operacional ou o gate de manutenção.

| Arquivo | SHA-256 |
| --- | --- |
| `server/maintenance-v2.mjs` | `d24b11dad19071c02b00f59b4adf1f27d72a0e3bb93c3d549a1b1f5b6d6f7684` |
| `tests/maintenance-v2.test.mjs` | `d05dfd8296bdcda3dff703e39b638b6fad0a5f3d5cca4bd38a2a2aee7ac7ae8d` |
| `server/app.mjs` | `63e211465f477ab1312b730d184cd6b943fc59446090f687e838649467c9902e` |

Não houve alteração do runtime nem da base operacional; nenhuma chamada ao SES foi feita.
