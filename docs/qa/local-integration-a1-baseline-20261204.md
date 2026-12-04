# Integração local — baseline V5 e correção A1

**Checkpoint:** branch `codex/posta-final-local-integration-20261203`, HEAD `43fa401`, 04/12/2026. Este registro cobre a árvore combinada depois do [baseline V5 não selecionável](spool-v5-real-bundle-baseline-20261204.md), da [correção A1](story-1-2-1-recovery-latch-fix-20261204.md), do [parecer QA](story-1-2-1-recovery-latch-qa-review-20261204.md) e da [revisão arquitetural](story-1-2-1-a1-architecture-review-20261204.md). Os commits de integração desses últimos três recortes são `0a79174`, `6df6eb0`, `ecf13c5` e `43fa401`.

| Gate | Resultado na integração | Evidência |
| --- | --- | --- |
| `npm run lint` | Exit 0; seis infos, zero erros | Execução local em `43fa401` |
| `npm run typecheck` | Exit 0 | Execução local em `43fa401` |
| `npm run build` | Exit 0 | Execução local em `43fa401` |
| `npm test` | Exit 0; 2.323 testes, 2.199 PASS, 124 skips, zero falhas | Log local `/tmp/posta-integration-after-a1-npm-20261204.log`, SHA-256 `142e47c5defe22abfb8a40160924b3c3bb2b6433a6403ba85ab6dc3f7a0a2f70` |
| `TMPDIR=/Users/pedroaugusto/t npm run test:python` | Exit 0; 845 testes, 108 skips, zero falhas | Log local `/tmp/posta-integration-after-a1-python-20261204.log`, SHA-256 `533555eca36c35cb326e86a3226d293eba9d538bc131a42f17539e19e62a315d` |
| `git diff --check 0b696d2..43fa401` | Exit 0 | Sem erro de whitespace |

O latch `recoveryRequired` é marcado antes do fence quando `observeHead` falha ou responde UNKNOWN na composição **exclusiva da fixture**. QA reproduziu 21/21 e arquitetura 17/17 casos dirigidos em Linux nos seus worktrees. A rota pública continua no executor de auditoria integral; não houve seleção do readset `intake.unsubscribe.inspect`, aceite AC3/AC5/AC9 ou alteração do servidor implantado. O baseline V5 identifica os bytes atuais do bundle V4, sem provar a topologia/allowlist V5 de cinco processos nem selecionar policy/release.

As Stories [1.2.1](../stories/1.2.1.story.md) e [0.2.1](../stories/0.2.1.story.md) continuam `Ready` apenas para implementação local; as Stories mães 1.2 e 0.2 permanecem `Draft`. A origem P1 não está elegível para migração. Este checkpoint não acessou AWS nem banco real, não fez push ou deploy, e não concede grant, ACK, exclusão SQS ou envio.

## File List

- `docs/qa/local-integration-a1-baseline-20261204.md`
- `docs/estado-do-projeto.md`
- `docs/stories/1.2.1.story.md`
