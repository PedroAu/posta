# Integração local — módulos fechados de spool e descadastro

**Checkout:** `codex/posta-final-local-integration-20261203`, HEAD `afccff1` em 04/12/2026. As [Stories 0.2.1](../stories/0.2.1.story.md) e [1.2.1](../stories/1.2.1.story.md) estão `Ready` somente para implementação local. O checkout principal em `/Users/pedroaugusto/Documents/Pedro/Emails` não foi modificado por esta integração.

Foram integrados o readset privado 0018 de descadastro, ainda não selecionado no contexto público, e os protótipos V5 de codec, pares locais, recibo e monitor, ainda sem policy/release selecionável. Os commits de QA, dados e arquitetura vinculados às stories autorizaram apenas essa integração local. A Story 0.2 mãe e a Story 1.2 mãe continuam `Draft/NO-GO`; AC3/AC5 da 1.2.1 e AC1–6 da 0.2.1 não foram aceitos.

| Gate na árvore integrada | Resultado | Evidência local |
| --- | --- | --- |
| `npm run lint` | Exit 0; seis infos, zero erros | `/tmp/posta-v5-integration-lint-20261204.log` |
| `npm run typecheck` | Exit 0 | `/tmp/posta-v5-integration-typecheck-20261204.log` |
| `npm run build` | Exit 0 | `/tmp/posta-v5-integration-build-20261204.log` |
| `npm test` | Exit 0; 2.306 testes, 2.199 PASS, 107 skips, zero falhas | SHA-256 do log `80b8c9d23940ef6d727b268b91f57147ffd97c770e5d25aea0f6dbca2747547a` |
| `npm run test:python` | Exit 0; 843 testes, 107 skips, zero falhas | SHA-256 do log `43bad5b7d896df83f1f15444cd79ada22bf057952c6eeed5eed5a0974f11ebed` |
| `git diff --check 6b7f417..afccff1` | Exit 0 | integração local |

A primeira execução Python usou um `TMPDIR` privado longo e registrou 16 erros `AF_UNIX path too long`. Todos os 16 tracebacks eram desse tipo. A repetição usou diretório privado e canônico curto, `/Users/pedroaugusto/t`, e terminou sem falhas. O diretório `tests/` desta worktree já tinha o GID do processo; nenhuma mudança de conteúdo foi necessária. Essa correção de ambiente não prova o comportamento em produção.

**Limites:** os testes Linux dirigidos e as suítes gerais exercitam módulos/fixtures locais. Ainda faltam ligação autenticada de descadastro ao contexto/`observeHead`/FD6 com latch de recuperação, revisão de seus negativos, release V5 real com verificador de cinco processos e inventário dos FDs Node/SQLite por fase, além dos gates de origem P1/P2, ingressos, AWS e implantação. Não houve AWS, push, deploy, grant, ACK, `DeleteMessage` ou envio neste checkpoint.
