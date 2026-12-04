# Integração local — prova FD7 128+1 da Story 1.2.1

Data: 04/12/2026. Branch `codex/posta-final-local-integration-20261203`. Recorte: commit `51af9da` da fixture @dev, parecer de dados `6e4bc80` e contraprova/parecer QA `80bdb40`. A branch não foi implantada ou enviada ao remoto.

## Evidência integrada

O handler local selecionado para `intake.unsubscribe.inspect` no target0018 foi exercitado com 129 registros físicos `cancel` em fixture Linux. O gateway autenticado devolveu 128 itens e cursor, depois 1 item e término do intervalo. O FD7 retornou `{found:false}` após 258 preparações físicas de leitura (129 por fase) e um `observeHead`, sem `reserve`. A falha injetada na verificação física nº 129 retornou 503 antes de observar a autoridade. A contraprova QA confirmou que `DatabaseSync.prototype.prepare` foi restaurado depois do sucesso e do 503.

A fixture removeu temporariamente a trigger de não repetição para criar essa história adversarial, restaurou seu SQL exato antes de finalizar checkpoint/journal e alinhou apenas o head remoto simulado. Portanto a prova cobre leitura de uma origem sintética autenticada, não uma sequência válida de writes do produto ou autoridade externa. A instrumentação conta verificações físicas, não mede diretamente páginas internas do FD7; a divisão 128+1 foi observada no gateway da mesma raiz e segue do leitor selecionado com `limit:128` até `rangeExhausted`.

## Gates na árvore integrada

| Verificação | Resultado | Log SHA-256 |
| --- | --- | --- |
| `npm run lint` | PASS, zero erros | `3a96bebbd28ede0c5fd85cc3051a608ea390a92c8d2293074f12bcd8f9a2d57f` |
| `npm run typecheck` | PASS | `809ef3abe4a6d21938a073d6e19ae7a489347937b99131a3ee1ed12ce36dadb5` |
| `npm run build` | PASS | `681c6fa121bdfdd1ab91e9afb9db82b63ea3711891c0b12b70400585753948b4` |
| `npm test` | 2.346 testes; 2.202 PASS, 144 skips, zero falhas | `de519056839bdd1169d4334ce96d8466d078403b09c2d638f665db0ccd87aedc` |
| Linux Node 22, quatro arquivos sem QA novo | 14/14 PASS, zero skips/falhas | `caf730713785408d2b045fd35e0a54a90fad695dc9dd4642283f196d77f088a3` |
| Linux Node 22, cinco arquivos com QA novo | 15/15 PASS, zero skips/falhas | `2a0d59b2c1796790d12eb1dc09a738f6e9ef7b47ceb3e40ae56a966e884a0b8c` |

Os quatro comandos npm começaram no commit `51af9da`; o teste QA novo foi integrado em seguida e está incluído na bateria Linux 15/15. Como esse teste é exclusivo de Linux e verifica restauração do protótipo após o próprio teste principal, a bateria final é o gate aplicável a essa adição. O primeiro comando Docker sem montagem de `node_modules` falhou no carregamento de dependências antes de executar testes; a repetição com montagem somente leitura passou e é o resultado Linux registrado. Os logs estão em `/tmp/posta-final-page129-{lint,typecheck,build,test,linux,qa-linux}-20261204.log` na máquina local. Nenhum Python mudou neste recorte; a suíte Python completa passou anteriormente no checkpoint combinado `5a26785` e na rodada posterior de 869 testes registrada antes desta fixture.

## Decisão e pendências

@data-engineer, @qa e @architect deram GO para integração local da fixture, com [parecer de dados](story-1-2-1-page129-fd7-data-review-20261204.md), [parecer QA](story-1-2-1-page129-fd7-qa-review-20261204.md) e [parecer arquitetural](story-1-2-1-page129-architect-review-20261204.md). [PO revalidou](story-1-2-1-page129-po-lifecycle-20261204.md) o status `InProgress` da filha, mantendo a mãe 1.2 em `Draft`. Naquele checkpoint, AC5 e AC9 ainda não tinham aceite formal; o teste não habilitava descadastro persistido, ACK, agendamento, SES ou saída da manutenção. A verificação da origem P1 e os gates AWS/host seguem separadamente.

**Gate posterior:** [QA consolidou AC3/AC5](story-1-2-1-ac3-ac5-final-qa-gate-20261204.md) no código local com 39/39 testes Linux e deu GO formal QA **somente local**. [PO registrou o lifecycle](story-1-2-1-ac3-ac5-po-lifecycle-20261204.md): a filha continua `InProgress` até @dev concluir checklist/File List e a transição que lhe cabe. AC9, P1 real, implantação e produção permanecem bloqueados; o primeiro parecer deste relatório descreve o estado anterior a esse gate QA consolidado.

**Gate da Story posterior:** @dev concluiu o [handoff `InReview`](story-1-2-1-dev-inreview-handoff-20261204.md); o [gate QA da filha](story-1-2-1-story-qa-gate-20261204.md) decidiu **Done — CONCERNS somente local**. As ressalvas de sincronização de status e contagem da File List foram corrigidas na documentação integrada após o gate. AC9, P1 real, implantação e produção continuam bloqueados.

## File List

- `tests/operational-unsubscribe-page129-fd7.test.mjs` e `tests/helpers/operational-main-v3-fixture.mjs` — fixture @dev.
- `tests/qa-unsubscribe-page129-cleanup.test.mjs` — contraprova QA.
- `docs/qa/story-1-2-1-page129-fd7-local-20261204.md` e pareceres de dados/QA — evidência e limites.
- `docs/stories/1.2.1.story.md` — transição @dev e checklist/File List.
- Este relatório — gates da árvore integrada.
