# Integração local — FD7 de fixture, V0 sintético e helper V5

**Checkpoint:** branch `codex/posta-final-local-integration-20261203`, HEAD `26c2c14`, 04/12/2026. A árvore integrada contém o [seletor FD7 exclusivo de fixture](story-1-2-1-fd7-fixture-selection-20261204.md), os [oráculos V0 sintéticos](story-1-1-2-v0-storage-bag-oracles-20261204.md) e o [comparador FD V5 puro](story-0-2-1-v5-inventory-comparator-fix-20261204.md), com revisões independentes QA/arquitetura e [decisão PO](posta-po-local-slices-lifecycle-20261204.md). O checkout principal permanece em `7407304` com arquivos não rastreados anteriores preservados; nenhuma destas alterações foi enviada ao remoto.

| Gate na árvore integrada | Resultado | SHA-256 do log local |
| --- | --- | --- |
| `npm run lint` | Exit 0; seis infos, zero erros | `8c9fa8c6cd95ee4ffc5de255a7493cd45b594b05593d4d422f15acb0c4dd7cc0` |
| `npm run typecheck` | Exit 0 | `809ef3abe4a6d21938a073d6e19ae7a489347937b99131a3ee1ed12ce36dadb5` |
| `npm run build` | Exit 0 | `7393c013e53c9715071b617e1092185441018c1c9cea724356a04b75fe4d90ea` |
| `npm test` | Exit 0; 2.333 testes, 2.202 PASS, 131 skips, zero falhas | `038ee4befab8b1f556bd062f750e77ef6894276365f2b52552aa24d288521422` |
| `TMPDIR=/Users/pedroaugusto/t npm run test:python` | Exit 0; 858 testes, 109 skips, zero falhas | `8c613a89143cffa8d72771ad064f963006d2d8d36d20682d3c01bc678bd2f5bd` |
| FD7 Linux, cinco arquivos de teste | 23/23 PASS | `1fac193f34930116cf89df96e31fa6b0f5ae2cec8b4f42348150ade45ae9814c` |
| V0 Node focado | 10/10 PASS | `ca967d20a29e59871e68e9d960bec81c8ee8dcaae88e9843b0b26b72d7b9c732` |
| V5 Python Linux focado | 13/13 PASS | `01b1a2ee0d4d817934e79b6ea08ebc378571f41fac5768353912e413e3fe4206` |
| `git diff --check c48ad82..26c2c14` | Exit 0 | Sem erro de whitespace |

Os logs completos dos cinco primeiros gates estão em `/tmp/posta-integration-after-v5-{lint,typecheck,build,npm,python}-20261204.log`. Os três logs focados estão em `/tmp/posta-integration-{fd7-linux,v0-focused,v5-inventory-linux}-20261204.log`. São artefatos locais, não evidência do host de produção. A suíte Python criou e removeu seus próprios diretórios temporários; `git status --short` terminou limpo.

**Limites:** o handler operacional de descadastro continua na auditoria integral; o seletor novo é guardado para fixture Linux. Os oráculos V0 não qualificam a cópia P1 nem autorizam conversor. O comparador V5 não é chamado pelo supervisor e ainda aceita associação incorreta de watch após reutilização do número do FD no caso I1 [reproduzido em Linux](story-0-2-1-v5-inventory-architecture-review-20261204.md). Seu uso como verificador vivo, policy ou release está bloqueado. As Stories 0.2.1/1.2.1 seguem `Ready` só para implementação local; 1.1.2 segue `Draft`. As mães 0.2/1.2 continuam `Draft`. Nenhuma AWS API, banco real, deploy, grant, ACK, `DeleteMessage` ou envio foi executado neste checkpoint.

## File List

- `docs/qa/local-integration-fd7-v0-v5-20261204.md`
- `docs/estado-do-projeto.md`
- `docs/stories/0.2.1.story.md`
- `docs/stories/1.2.1.story.md`
- `docs/stories/1.1.2.story.md`
