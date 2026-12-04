# Story 1.2.1 — gate QA do handoff InReview

Data: 04/12/2026. Revisão independente da Story no commit integrado `145b42b`, em worktree isolada. Handoff @dev: [autoavaliação DoD](story-1-2-1-dev-inreview-handoff-20261204.md). Gate AIOX: [1.2.1-readset-local-unsubscribe-inspect.yml](gates/1.2.1-readset-local-unsubscribe-inspect.yml).

## Veredito e lifecycle

**CONCERNS para a Story filha; `InReview → Done` somente no escopo local.** AC1–5 e o DoD executável da filha estão atendidos pelo handler selecionado no código local e pelas provas em fixture. O gate QA funcional anterior deu [GO formal local a AC3/AC5](story-1-2-1-ac3-ac5-final-qa-gate-20261204.md), após revisar SQL/NULL/multiplicidade, 128+1 no FD7 selecionado, duas fases, `observeHead`, FD6/fence/latch, source0017/V1, V2 intermediário e negativos. AC1/AC2/AC4 aparecem na matriz e nos testes do mesmo conjunto. A transição `Done` segue a regra AIOX para `CONCERNS`, sem ampliar o aceite.

**AC9 da mãe 1.2: BLOCK. Produção/P1 real/AWS/ingresso durável/ACK/agendamento/envio: BLOCK.** A mãe continua `Draft`; as fixtures sintéticas não qualificam o banco do host, latência ou sondas concorrentes, autoridade externa nem os outros readsets.

## Conferência do DoD e do handoff

| Item | Resultado |
| --- | --- |
| AC1–5 e escopo | Cobertos localmente. Target0018 usa readset selecionado; source0017/V1 mantém auditoria integral; outro V2 falha 503. Contrato, teste e pareceres independentes estão ligados na Story. |
| Checklist e File List | 18 itens executáveis marcados `[x]`, nenhum aberto. 51 entradas, 45 caminhos únicos, todos existentes. A contagem “50 caminhos” no handoff é inexata, sem arquivo faltante. QA não alterou seções reservadas ao @dev. |
| Código e dependências | `git diff --name-only 808f773..145b42b -- server tests packages bin` vazio; o handoff `14a1f19..145b42b` altera apenas Story e relatório documental. Nenhuma dependência, variável ou código novo foi introduzido pelo handoff. |
| Gates e testes | Gate funcional integrado: 39/39 Linux; gate de integração: lint, typecheck, build PASS e `npm test` 2.346 totais, 2.202 PASS, 144 skips, zero falhas. A prova 129 Linux foi executada separadamente, pois a suíte macOS a pula. Não se repetiu suíte ampla após diff exclusivamente documental. `git diff --check 14a1f19..145b42b` passou. |
| CodeRabbit | O handoff registra `coderabbit review --light -t uncommitted` com “No findings” para o diff documental disponível no início da varredura. O relatório de handoff criado depois ficou fora dela; isso limita a evidência automatizada, sem mudança de código ou finding funcional novo. |

## Ressalva documental

O [índice](../stories/README.md) ainda diz `InProgress até handoff @dev` e o [resumo do projeto](../estado-do-projeto.md) ainda descreve `InProgress` como estado corrente, embora o handoff já esteja em `InReview` e este gate aplique `Done` local. @dev/integrador deve sincronizar esses dois catálogos e corrigir a contagem da File List no handoff. Isso justifica `CONCERNS`; não há lacuna funcional local conhecida que exija retornar a Story para `InProgress`.

## File List desta revisão

- `docs/qa/gates/1.2.1-readset-local-unsubscribe-inspect.yml` — decisão estruturada.
- `docs/qa/story-1-2-1-story-qa-gate-20261204.md` — este parecer.
- `docs/stories/1.2.1.story.md` — apenas `Status`, `Change Log` e `QA Results`, conforme autoridade QA.

Sem AWS, push, execução no host, ACK, agendamento ou envio.
