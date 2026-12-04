# Story 1.2.1 — prova local 128+1 pelo FD7 efetivo

Data: 04/12/2026. Branch isolada `codex/posta-121-page129-fd7-20261204`, base `1b08300`. Escopo: apenas fixture Linux e documentação da Story. Nenhuma AWS, banco do host, implantação, envio, ACK ou descadastro foi executado.

## Resultado e limites

**PASS local do vetor 128+1 no handler FD7 efetivo.** Depois da publicação sintética de um job, a fixture fechou o contexto, materializou 129 linhas `cancel` para a mesma intenção, recompôs o checkpoint V2 e avançou o journal com uma entrada `checkpoint` autenticada pela chave da fixture. A autoridade remota simulada confirmou exatamente o novo head. O contexto foi recarregado pelos verificadores existentes; o catálogo business permaneceu no pin `target0018` `73448b5f…` e o gateway conservou os índices existentes. Não houve override do request nem fallback para auditoria integral.

O teste leu o intervalo autenticado `read_schedule_audit_v1` na raiz atual: primeira página com 128 itens e cursor de continuação; segunda com 1 item, `rangeExhausted=true` e cursor nulo. A SQL original de `posta_visible_jobs` retornou zero linhas para o token. A chamada da operação `intake.unsubscribe.inspect` pelo loop FD7 selecionado retornou HTTP 200 e `{found:false}`, com exatamente uma chamada `observeHead` e nenhuma `reserve`. Uma instrumentação temporária de `DatabaseSync.prototype.prepare`, restrita à chamada, contou **258 verificações físicas** da tabela audit: 129 na primeira prova e 129 na segunda. O journal e os 129 registros permaneceram iguais após o lookup; o token não apareceu na resposta. Em uma segunda chamada, falhar a verificação física do 129º registro produziu **503 antes de `observeHead`**, sem reserva. O teste não instrumenta diretamente a quantidade interna de páginas do FD7: a divisão de 128+1 decorre do intervalo observado na mesma raiz e do `consumePages`/`projectToken` selecionado, que usa `limit:128` e consome o intervalo inteiro em cada fase.

**Limite da história adversarial:** o schema 0018 exato mantém `jobs.token UNIQUE` e a trigger `campaign_schedule_audit_no_replace` impede 129 cancelamentos normais de uma intenção. A fixture removeu temporariamente somente essa trigger para inserir a história artificial e restaurou seu SQL exato **antes** de finalizar checkpoint/journal e recarregar o contexto. Essa escrita é inválida como operação do produto e não representa uma origem real. A prova demonstra que o leitor selecionado consome corretamente uma origem adversarial autenticada com o catálogo pinado; não autoriza relaxar a trigger, declarar prontidão de produção ou aceitar AC5/AC9 isoladamente.

## Verificação

- Docker Linux `node:22.23.5-bookworm`, sem rede externa: `node --test tests/operational-unsubscribe-page129-fd7.test.mjs tests/operational-unsubscribe-effective-selection.test.mjs tests/data-unsubscribe-effective-selection-review.test.mjs tests/architect-unsubscribe-context-review.test.mjs` — **14/14 PASS**, zero skips/falhas. Inclui fallback source0017 com auditoria integral antes/depois, rejeição de schema intermediário e drift, FD6 revogado, UNKNOWN e journal adversarial.
- Após acrescentar os oráculos das 258 verificações físicas, ausência de escrita e falha no registro 129, repetir `node --test tests/operational-unsubscribe-page129-fd7.test.mjs` no mesmo Docker Linux — **1/1 PASS**, zero skips/falhas. A suíte dirigida 14/14 anterior não continha esses oráculos adicionais.
- `npm run lint` — PASS, seis infos preexistentes, zero erros.
- `npm run typecheck` — PASS.
- `npm run build` — PASS.
- `npm test` — **2.346 testes, 2.202 PASS, 144 skips, zero falhas** em macOS. O novo teste Linux aparece como skip nessa suíte; seus oráculos finais foram repetidos no Linux dirigido após a suíte ampla.
- `git diff --check` — PASS.

## File List

- `tests/operational-unsubscribe-page129-fd7.test.mjs` — fixture da história 128+1, autenticação e chamada FD7.
- `tests/helpers/operational-main-v3-fixture.mjs` — avanço estritamente sintético do head remoto da fixture, restrito a `POSTA_TEST_SLICE=1`.
- `docs/stories/1.2.1.story.md` — Ready → InProgress por @dev, checklist e File List; AC5/AC9 continuam abertos.
- `docs/qa/story-1-2-1-page129-fd7-local-20261204.md` — este relatório.
