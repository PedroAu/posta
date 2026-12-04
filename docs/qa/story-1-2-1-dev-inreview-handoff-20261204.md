# Story 1.2.1 — autoavaliação DoD e handoff @dev

Data: 04/12/2026. Base integrada `14a1f19`, derivada do gate QA local `4cdf26b` e da revalidação PO `9b4f1ec`. Esta alteração é **somente documental**: fecha o checklist da filha e registra `InProgress → InReview` para o gate da Story. Não altera código, AWS, SQLite do host, serviço, campanha ou envio.

## Decisão de handoff

Os cinco critérios de aceite da **Story filha no escopo local** têm implementação, testes e pareceres convergentes. [QA consolidado](story-1-2-1-ac3-ac5-final-qa-gate-20261204.md) deu GO formal local para AC3/AC5, incluindo SQL/NULL/multiplicidade, 128+1 no FD7 selecionado, duas fases, FD6, fallback source0017/V1 e negativos. AC1/AC2/AC4 constam da mesma matriz e dos pareceres anteriores. A [decisão PO](story-1-2-1-ac3-ac5-po-lifecycle-20261204.md) reservou a transição para @dev. Todos os itens executáveis do checklist da filha estão marcados; @qa ainda decide o gate de Story após este handoff. `InReview` não significa `Done`, release ou operação externa.

## DoD @dev

| Seção | Resultado | Evidência ou limite |
| --- | --- | --- |
| Requisitos e AC1–5 | **[x] Local** | Handler target0018 selecionado, fallback autorizado e erros fechados; QA formal local AC3/AC5 no commit integrado. AC9 pertence à Story mãe e permanece aberto. |
| Código, segurança e estrutura | **[x]** | Nenhum código novo neste handoff. O diff de implementação já foi revisto por @architect, @data-engineer e @qa; nenhum segredo, dependência ou configuração foi adicionado por esta transição. |
| Testes e verificação | **[x] Local** | QA repetiu 39/39 Linux; gate integrado registrou 15/15 Linux, `npm test` 2.346 totais/2.202 PASS/144 skips/zero falhas, lint/typecheck/build PASS. A rota FD7 e os negativos foram exercitados em fixture, sem UI ou host real. |
| Administração da Story | **[x]** | Checklist local completo; a File List no handoff tinha 51 entradas e 45 caminhos únicos, todos existentes. Este relatório e a transição foram acrescentados à File List e ao Change Log. |
| Dependências, build e documentação | **[x]** | Nenhuma dependência ou variável nova; build/gates integrados passam. Contrato, limites sintéticos, pareceres e estado da mãe estão documentados. |
| CodeRabbit no handoff | **[x]** | `coderabbit review --light -t uncommitted` concluiu com **No findings** sobre o diff documental disponível quando a revisão iniciou. O relatório de DoD criado durante a execução não integrou esse scan; CodeRabbit não substitui QA nem gate pre-push. |

**Fora do DoD desta filha:** AC9 (baseline representativa, sondas concorrentes e demais readsets), qualificação da origem P1/host, autoridade de produção, implantação, ingresso durável, ACK, agendamento real e envio. A Story 1.2 permanece `Draft`. A história de 129 cancelamentos foi criada por bypass temporário da trigger exclusivamente na fixture; o teste não prova escrita normal do produto nem mede diretamente as páginas internas do FD7.

Nenhum teste amplo foi repetido neste handoff documental: os gates foram executados e validados no checkpoint integrado; `git diff --check` e referências da File List são conferidos neste patch. Nenhum item funcional local pendente foi identificado para a revisão da Story.

**Confirmação @dev:** os itens aplicáveis do DoD do recorte local foram atendidos. Não há alteração de código ou dependência neste handoff. Os limites operacionais acima pertencem à Story mãe e aos gates de release, não constituem aceite da filha para produção.

## File List deste handoff

- `docs/stories/1.2.1.story.md` — checklist, Dev Agent Record, Change Log e status `InReview`.
- `docs/qa/story-1-2-1-dev-inreview-handoff-20261204.md` — esta autoavaliação DoD.
