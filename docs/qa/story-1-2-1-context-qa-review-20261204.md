# Story 1.2.1 — QA independente da composição candidata no contexto

Data: 04/12/2026. Checkpoint revisado: `fca1395` sobre `6b7f417`. Escopo: composição `executeOperationalPublicTokenLookupCandidateFixture`, readset privado 0018, fixture Linux e regressões locais. Sem AWS, banco de produção, ingresso, ACK, grant ou envio.

## Vereditos separados

| Decisão | QA | Alcance |
| --- | --- | --- |
| Integrar função e testes **somente como fixture Linux não selecionada** | **GO/PASS** | Preserva `Ready` da Story 1.2.1 para implementação local. A função exige Linux, `NODE_ENV=test`, `POSTA_TEST_SLICE=1`, contexto marcado fixture e ausência de Lambda. FD7 e o executor público continuam chamando `executeOperationalPublicTokenLookup` integral. |
| Selecionar fastpath, substituir auditoria integral ou aceitar AC3/AC5/AC9 | **BLOCK** | Não existe seleção produtiva revisada neste checkpoint. A Story 1.2 permanece `Draft`, AC9 aberto. Faltam implementação/integração do caminho selecionado, gate convergido sobre o código final e baseline operacional representativa da Story mãe. O estado de recuperação em exceção de transporte requer definição/prova específica antes da seleção. |

## Evidências locais reproduzidas por QA

| Comando / revisão | Resultado | O que prova e limite |
| --- | --- | --- |
| Docker Linux/Node 22.23.5, sem rede, `node --test tests/operational-unsubscribe-context-candidate.test.mjs tests/operational-public-unsubscribe-read.test.mjs tests/queue-result-operational-0018.test.mjs` | **15/15 PASS**, zero skips | Duas fases, source0017 com corrupção após observação, FD6, UNKNOWN, drift do schema 0018, linha física alterada, concorrência, HTTP 200/404/503 e regressão do caminho integral. São fixtures, não rota selecionada. |
| Mesmo Docker, `node --test tests/operational-unsubscribe-readset.test.mjs tests/architect-unsubscribe-readset-review.test.mjs` | **12/12 PASS**, zero skips | SQL/view e readset privado: `NULL`, LEFT JOIN, multiplicidade, `item.count`, páginas 128/129, cursor/root/cardinalidade, one-shot, schema e índice adulterados. Os vetores 128/129 deste conjunto incluem páginas sintéticas; não constituem execução do contexto com 129 cancelamentos reais. |
| Docker Linux/Node 22.23.5, `node --test tests/architect-unsubscribe-context-review.test.mjs tests/operational-unsubscribe-context-candidate.test.mjs` sobre revisão independente congelada `d246f63` | **13/13 PASS**, zero skips: 5 contraprovas de arquitetura e 8 do candidato | Journal alternativo válido/HMAC com snapshot igual e head avançado rejeitado; versão adulterada rejeitada; V1 admitido com auditorias antes/depois; throw do cliente branded falha 503 e segunda chamada é recusada antes de `status()`; gateway real devolve 128+1 linhas de cancelamento e a prova é refeita/consumida uma vez. O histórico 129 é adversarial sintético com trigger restaurado; esse ensaio de gateway não atravessa o contexto/FD7. |
| `npm run lint`, `npm run typecheck`, `npm run build` | **PASS** separados; lint com seis infos e zero erros | Gates estáticos e build do checkpoint. |
| `git diff 6b7f417..fca1395 --check` e busca de usos da função candidata | **PASS**; apenas export e testes referenciam candidato | Diff íntegro e ausência de seleção no executor/FD7 deste checkpoint. |

O revisor de arquitetura rodou `npm test` integral no mesmo código de aplicação, acrescido apenas de testes/documentação: **2.316 testes, 2.196 PASS, 120 skips, zero falhas**. A primeira tentativa QA de `npm test` na worktree documental isolada falhou na resolução de pacotes (`@aws-sdk/client-dynamodb`, `zod`) porque aquela worktree não tinha `node_modules`; não foi falha de asserção. Os testes dirigidos QA acima usaram Docker com o `node_modules` do projeto montado. A execução integral QA em Docker foi iniciada para repetir o gate com essas dependências; seu resultado será registrado separadamente se concluído.

O teste HTTP confirma que corpos de resposta 200/404/503 não expõem o token nem email da fixture. O token necessariamente integra o **request** da rota de descadastro já existente; esta prova não afirma ausência dele na entrada FD7, nem audita todos os logs. O retorno candidato é somente `{found:boolean}`. Request inválido mantém 400 por ser capturado antes do `try`; falhas da composição retornam 503, sem conversão em `found:false`.

## Contrato de duas fases e observação pendente

A composição fecha a primeira transação antes de `observeHead` e abre outra para reprovar a leitura. `sameHead` compara `version`, `position`, `commitment` e `snapshot`; o target0018 usa prova privada de uso único e falha sem fallback em schema/prova incorretos. Source0017/V1 segue auditoria integral. O `fence()` consulta contexto e sessão FD6 em ambas as fases, e `domainBusy` cobre o await.

Há uma diferença entre **falhar fechado** e **registrar recuperação necessária** quando o cliente branded lança exceção durante `observeHead`. A falha pode invalidar o canal antes do `fence()` posterior; o `fence()` lança 503 antes da atribuição `state.recoveryRequired=true`, que só ocorre para uma resposta remota não confirmada. A segunda chamada também é recusada porque o cliente ficou inválido, mas isso não prova o latch de recuperação. `context.status().recoveryRequired` reflete a observação capturada no carregamento, não esse estado mutável; `status()` também pode fechar o contexto ao detectar canal inválido. Antes de selecionar o caminho real, definir e testar se toda falha de transporte deve ativar o latch ou registrar explicitamente que a invalidação do cliente é o mecanismo de fechamento.

As contraprovas da revisão independente `d246f63`, reproduzidas por QA, fecham lacunas do **ensaio** de journal autenticado com snapshot igual, V1 e 128+1 pelo gateway. Para encerrar AC3/AC5 no **código selecionado**, repetir os vetores relevantes pela rota efetiva, inclusive FD6/fence, UNKNOWN/throw, 503, cardinalidade, one-shot e limites de resposta, sobre o diff integrado; tratar explicitamente o latch de recuperação. O checkpoint `fca1395` não contém a seleção. AC9 da mãe também requer baseline de responsividade e demais readsets.

File List QA: este relatório e a seção `QA Results` de `docs/stories/1.2.1.story.md`. Nenhum arquivo de aplicação foi alterado por QA.
