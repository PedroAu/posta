# Revisão independente de dados — fixture FD7 128+1

Data: 04/12/2026. Revisor: @data-engineer. Recorte: commit `00c6d0f` da Story 1.2.1, somente integração local. **GO para integrar a fixture e o relatório local; AC5, AC9 e operação produtiva permanecem abertos.**

## Integridade conferida

- A fixture publica um job, fecha o contexto, insere **129 linhas físicas** `cancel` para a mesma intenção e restaura o SQL exato de `campaign_schedule_audit_no_replace` antes de finalizar o checkpoint. O catálogo business continua no pin `target0018`; a raiz V2 recomposta coincide com o gateway e o novo head é autenticado no journal local. A história foi criada removendo temporariamente uma trigger do produto, portanto não representa uma transação normal.
- O teste confere a página de 128 registros, o cursor de continuação e a página terminal de 1 registro na mesma raiz. A consulta SQL original de `posta_visible_jobs` retorna zero. Pelo loop FD7 selecionado, a resposta é `{found:false}`; a instrumentação conta 258 preparações de leitura física da audit, correspondentes a 129 registros em cada uma das duas provas. O código do leitor usa `limit:128` e consome o intervalo até `rangeExhausted`; o teste não conta diretamente as chamadas internas de paginação do FD7.
- A segunda prova ocorre após um `observeHead` confirmado pelo **fake** da fixture, com nova transação e comparação de transcrição. Não há `reserve`, mudança no journal/head ou nas 129 linhas após o lookup, nem token na resposta. A injeção de falha no 129º acesso físico retorna 503 antes de `observeHead` e sem reserva.
- `confirmSyntheticFixtureHead` só altera o estado remoto simulado e exige `POSTA_TEST_SLICE=1`, com avanço monotônico de posição e versão. Não é confirmação independente da autoridade, nem evidencia contenção, recuperação ou origem da história artificial.

## Reexecução independente

Em Docker Linux `node:22.23.5-bookworm`, sem rede externa e com `node_modules` montado somente para leitura:

```text
node --test tests/operational-unsubscribe-page129-fd7.test.mjs
1/1 PASS; zero skips ou falhas

node --test tests/operational-unsubscribe-page129-fd7.test.mjs tests/operational-unsubscribe-effective-selection.test.mjs tests/data-unsubscribe-effective-selection-review.test.mjs tests/architect-unsubscribe-context-review.test.mjs
14/14 PASS; zero skips ou falhas
```

O primeiro comando sem a montagem de `node_modules` não chegou ao teste por falta de `zod`; foi corrigido apenas o ambiente Docker, sem mudança de fonte. `git diff --check` passou. Os gates amplos registrados pelo autor em `story-1-2-1-page129-fd7-local-20261204.md` não foram reexecutados nesta revisão.

**Limite de decisão:** o GO cobre a evidência local da fixture `00c6d0f`. A seleção operacional, o aceite consolidado de AC5 e o AC9 exigem revisão convergente na árvore integrada e provas externas próprias; esta fixture não autoriza ACK, descadastro persistido ou envio.
