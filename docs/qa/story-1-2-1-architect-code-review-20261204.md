# Story1.2.1 — revisão arquitetural independente do código privado

Base examinada: **f3c52be269c8b1320d8a29a6eb734ce4e3c1e9f6**. Worktree de revisão isolada `/private/tmp/posta-121-architect-review-20261204`. Referências: [Story1.2.1](../stories/1.2.1.story.md), [contrato](../architecture/ac9-unsubscribe-inspect-readset-v1-20261204.md), [relatório autor](story-1-2-1-unsubscribe-readset-local-20261204.md). Sem alterações de implementação, AWS, banco real ou envio.

## Decisão

**GO arquitetural para integrar os módulos privados não selecionados**, sujeito ao gate independente QA e gates convergidos da integração. Não encontrei bypass de raiz, página, multiplicidade ou marca opaca neste recorte. O módulo/gateway importado não é autoridade operacional e o contexto público permanece no caminho integral. **GO para desenvolver a ligação candidata em worktree isolada**, conforme requisitos abaixo; **BLOCK para aceitar/habilitar o fastpath conectado**, fechar AC3/AC5 ou aceitar AC9 antes da prova pelo contexto/observeHead/FD6. Não há decisão de promoção de lifecycle por @architect.

## Evidência por fronteira

| Fronteira | Achado confirmado | Limite |
| --- | --- | --- |
| Schema/catálogo/root | `operational-unsubscribe-readset.mjs:191–203` exige pin0018, lista dos cinco índices e catálogo estável; source0017 é o único `undefined`. Gateway mantém snapshot/schema/fence/counters antes/depois do dispatcher. | Erros do próprio gateway podem ser Error genérico sem status503; a integração deve mapear indisponibilidade sem fallback. |
| Cursor/ausência | `consumePages:66–97` começa sem cursor, encadeia nextCursor real, rejeita repetição/ciclo, root global/índice/primário divergente, cardinalidade inconsistente e terminal isolado. As páginas originais são autenticadas pelo gateway; fixture de páginas não emite marca. | Vetor128/129 do autor é seam sintético; não comprova uma cadeia adulterada no gateway real. Reusar/adicionar contraprovas de cursor MAC/root/namespace do gateway. |
| SQL/NULL/multiplicidade | `projectToken:117–166` não executa view física depois da prova. idNULL não consulta prefixo NULL; LEFT JOIN preserva ocorrências; count de j/b/h multiplica, materialization/audit usam EXISTS/NOT EXISTS. Controle de fila não é dependência da projeção; cancel de intenção é. Inteiros usam BigInt. | Tipos/encodings não suportados falham fechados; não alegar compatibilidade além do pin. A fixture pura aceita duplicatas impossíveis no schema para testar o avaliador, sem mudar admissão. |
| One-shot/binding | `finish:211–219` elimina marca antes de comparar, reconstrói prova e compara db/gateway/root/anchor/request/schema/catálogo/transcrição/result. Marca fechada, falsa, consumida ou com outro tenant falha. | A marca contém snapshot/root, mas **não** version/position/commitment do journal nem sessão FD6. Essas vinculações precisam ser fechadas no contexto original; não aceitar a marca isolada como prova de head completo. |
| Batch | Dispatcher gateway tem kind e token próprios; recusa nesting/scope/compact, Promise/thenable, alterações de counters/data_version/root e revoga em finally. Não há callback/SQL vindo do HTTP. | `describeMainCheckpointV2Gateway` ainda chama snapshot integral de metadados além das fronteiras do batch: sem alegar número mínimo de snapshots ou ganho medido. |
| Privacidade/efeitos | Resultado de finish é somente `{found:boolean}`; transcrição e token ficam no WeakMap/hash privado; não há log, write, journal, provider, ACK ou grant novo. | Ainda falta provar serialização/erro HTTP/FD7 do contexto conectado e ausência de log/PII nessa fronteira. |

## Execução independente

Imagem Linux local `node:22.23.5-bookworm`, ID `sha256:7c400d78797d8cbe3f6bb21d2227b86af4cd24b0014cc9f62ff989cc16de988e`; rede none, pids-limit64, `/tmp` efêmero, fontes/dependências montadas read-only, `NODE_ENV=test`, `POSTA_TEST_SLICE=1`. Somente bases sintéticas da fixture. Cada arquivo foi executado por `node --test` em container separado; sem medição de desempenho ou alegação de janela exclusiva.

- Autor: `tests/operational-unsubscribe-readset.test.mjs`: **8/8 PASS**, zero skips, 4,720s.
- Independente: `tests/architect-unsubscribe-readset-review.test.mjs`: **4/4 PASS**, zero skips, 5,002s. Prova consumida após sucesso/close/troca de anchor; resultado mínimo; linha física alterada com DDL dos triggers restaurado e raiz antiga ainda igual recusada; índice autenticado removido/schema extra recusados em vez de fallback; tenant estrangeiro autenticado retornafalse.
- `biome lint tests/architect-unsubscribe-readset-review.test.mjs`, `node --check` e `git diff --check`: PASS.

A primeira tentativa de Docker não iniciou testes porque a nova worktree não tinha mountpoint node_modules sob bind read-only (exit125); foi criado diretório vazio local para receber o mount read-only e as duas execuções acima terminaram exit0. Nenhuma falha de produto foi mascarada. Não repeti npm test/lint/typecheck/build integrais do autor: esta revisão só acrescenta teste independente/evidência; gate convergido permanece responsabilidade da integração. O código f3c52be não foi modificado.

Logs versionados e SHA256:

- `docs/qa/story-1-2-1-architect-original-tests-20261204.log`: `c909f2f0c1e64f5f7963735d76f020f48c507b1724c869629f445ee30c03f2e3`.
- `docs/qa/story-1-2-1-architect-counterexamples-20261204.log`: `a172634a172588f4561b4a21df933654dbe8d334bdbc6076989d3a1c416bf3f2`.

## Handoff obrigatório para conectar ao contexto

1. Conservar captura de request, `domainBusy`, rejeição operationBusy/recoveryRequired, modo normal e sessão supervisor original. Usar somente gateway/anchor/db do contexto; não introduzir sessão de usuário ou tenant do caller. V1 admitido conserva caminho atual; V2source0017 retorna undefined e executa a auditoria integral existente **nas duas fases**, não apenas na primeira. Nenhum catch converte falha target0018 em fallback.
2. Na primeira transação capturar head indexado original e prova; guardar privadamente head completo `(version,position,commitment,snapshot)` ligado à mesma chamada/contexto/sessão/geração. Fechar transação antes do await. `observeHead` usa os valores originais; resultado diferente de RESPONSE_RECEIVED/CONFIRMED mantém503/recoveryRequired. A marca atual de root não substitui essa vinculação.
3. Segunda transação: verificar sessão/fence antes/depois, novo head completo igual e chamar finish para reproof integral/transcrição. Mesmo boolean found ou mesmo snapshot sem igualdade de version/position/commitment não basta. Head/root final e fence novamente antes/depois de fechar a transação e antes de responder; finally fecha marca e libera exclusão em qualquer erro.
4. Mapear falhas internas de gateway/readset para indisponibilidade503 na fronteira apropriada, conservando400 de input inválido. Não vazar erro com token/linhas, não retornarfalse por erro. `recoveryRequired` continua seguindo exatamente as regras do contexto, sem inventar recuperação de sucesso para UNKNOWN.
5. Testar contexto original/FD6/FD7: interpor mudança de head com mesmo boolean e/ou mesmo snapshot mas journal diferente; revogar sessão/fence em cada fronteira; UNKNOWN/timeout/commitment divergente; chamada concorrente; resultado privado perdido; marca de outro contexto/DB/gateway; source0017 duas auditorias contadas; V1; target0018 índice/schema/prova corrompidos sem fallback; serialização pública apenasboolean e ausência de PII nos logs. Não reutilizar callbacks de fixture para substituir supervisor/verifier nessas provas.

Enquanto esses casos não existem, os 12 PASS desta revisão cobrem apenas módulos privados e equivalência local. Relatório, controle novo e cleanup permanecem integrais; AC9, produção, ingresso durável e envio continuam abertos/bloqueados segundo suas próprias stories.
