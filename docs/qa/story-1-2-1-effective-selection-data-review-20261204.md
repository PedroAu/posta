# Story 1.2.1 — revisão independente de dados da seleção efetiva

Revisão @data-engineer dos commits `a78b2c7` e `77da0b6` em worktree isolada, frente ao [contrato AC9](../architecture/ac9-unsubscribe-inspect-readset-v1-20261204.md), à [Story 1.2.1](../stories/1.2.1.story.md), à consulta original de `inspectPublicTokenInSnapshot` e ao SQL pinado de `posta_visible_jobs`. Nenhuma AWS, banco do host, staging P1, implantação, disparo, ACK ou descadastro foi tocado.

## Pareceres separados

- **GO de dados para integrar somente o código local candidato**, sujeito aos pareceres independentes @architect/@qa e aos gates da árvore combinada. O handler efetivo seleciona o readset apenas no catálogo business target0018 exato; source0017 e V1 já admitidos seguem a auditoria integral. A contraprova nova passou pelo loop FD7 operacional, publicou um job sintético, leu a SQL original na view e obteve o mesmo `{found:true}` no handler, sem nova reserva nem token na resposta.
- **BLOCK para aceitar AC3/AC5 e para selecionar release/produção.** Esta revisão de dados não é o aceite funcional QA da composição, não prova a topologia da release nem substitui o conjunto adversarial completo em contexto. A Story 1.2 mãe continua `Draft` e AC9 aberto; relatório, controle e cleanup ainda dependem da auditoria integral. O P1 real não é fonte qualificada.

## Confronto do código com o contrato

| Fronteira | Evidência conferida | Limite |
| --- | --- | --- |
| Fonte e índices | Os SHA-256 atuais dos cinco arquivos fixados no contrato coincidem byte a byte com a tabela contratual. `REVISION_IDENTITY_SCHEMA_PINS` contém source0017 `6176f4d9…` e target0018 `73448b5f…`; os cinco índices de jobs, binding, staging, materialização e audit têm os nomes/prefixos previstos. | A conferência é local; não inventaria índice ou bundle do host. |
| SQL/cardinalidade | `projectToken` filtra o modo permitido e prova todos os jobs do prefixo secreto. Para cada job, percorre LEFT JOIN de binding e staging, com ramo nulo, EXISTS de materialização e NOT EXISTS de cancel de intenção. Usa `item.count` para multiplicidade física de j/b/h e conta m/a apenas como boolean. Zero, um e dois resultados geram respectivamente `false`, boolean de tenant e 503, como `LIMIT 2` da SQL original. | A equivalência adversarial existente é em avaliador de fixture; a nova contraprova cobre um job publicado no handler operacional. Não há prova de todos os estados pelo FD7 selecionado. |
| NULL e controle | `sqlEqual` recusa igualdade com `NULL`; id/intent nulos evitam prefixo nulo e preservam LEFT JOIN; status nulo não satisfaz `!= 'staged'`. O CASE de `campaign_queue_control_state` altera apenas `status` projetado, que esta consulta não lê; o `cancel` de intenção integra o WHERE. | Vetores impossíveis sob constraints 0018 foram testados no avaliador puro, sem alterar o pin produtivo. |
| Páginas/prova | A leitura usa o gateway autenticado, limita páginas a 128, exige `item.count`, cardinalidade, global/index/primary roots, cursor encadeado e exaustão terminal. Prova física/primária e catálogo completo são mantidos pelo gateway; cursor/request não vêm do HTTP. | A prova 128/129 existente usa gateway/readset manual após fechar o contexto; **não** passa pelo handler FD7 efetivo. Os negativos de cursor/root são do helper. Falta esse vetor no caminho selecionado para aceitar AC5. |
| Duas fases | O handler abre a primeira transação, constrói a prova opaca, fecha a transação antes de `observeHead`, exige CONFIRMED e abre segunda transação para revalidar head e refazer a prova. `finish` consome a WeakMap uma vez e compara schema, catálogo, transcrição e resultado. Revogação FD6, UNKNOWN e drift retornam 503. | Código local e fixtures; sem garantia de release ou observação AWS atual. |
| Ingresso/efeitos | O seletor FD7 fixa `intake.unsubscribe.inspect` no handler, sem callback do request. O ingresso usa a função apenas como diagnóstico, captura falhas como `unavailable` e sempre retorna HTTP 503, `persistenceConfirmed:false`, `ack:false`, `deletePermitted:false`, `send:false`. | O token chega no request FD7 existente; não aparece na resposta. Não há ingresso durável ou descadastro persistido nesta fatia. |

## Testes e limites

- Contraprova independente: `tests/data-unsubscribe-effective-selection-review.test.mjs` em Linux/Node22.23.5, rede desligada, loop FD7 real de fixture: **1/1 PASS**. O resultado foi cotejado com `SELECT id,tenant,token FROM posta_visible_jobs WHERE token=? AND mode IN ('smtp','ses','ses-test') LIMIT 2` após publicação sintética.
- Reproduzidos `tests/operational-unsubscribe-effective-selection.test.mjs` e `tests/operational-unsubscribe-readset.test.mjs`: **15/15 PASS**, incluindo source0017, target0018, schema intermediário, drift, UNKNOWN, FD6, SQL/NULL/multiplicidade e páginas/cursor/root.
- Reproduzidos testes de contexto `tests/operational-unsubscribe-context-candidate.test.mjs` e `tests/architect-unsubscribe-context-review.test.mjs`: **14/14 PASS**, incluindo journal alternativo autenticado, V1 e 129 cancelamentos no gateway privado após fechar o contexto.
- `npm run lint`, `npm run typecheck`, `npm run build`: PASS, lint com seis infos sem erro.
- `npm test`: **2.341 testes, 2.202 PASS, 139 skips, zero falhas**. O novo caso Linux é skip no macOS; sua passagem 1/1 no container é separada.
- `git diff --check`: PASS.

Logs locais SHA-256: contraprova independente Linux `69ba43e8d459efc697128dd24771432389514b8ded60d21127b7a71c0bb426e4`; readset+handler Linux `ee1f4a92788d6c242099cb3c526d4ef52560a2d2aac3bb2fa73f7374867f2a50`; contexto Linux `8fd6437feec98fecdae301df6ecd9e5587b68e7ff0d87d02c77a8f1825ca3d23`. Lint `12e0166a9911cfe50bffc9d8769b70b2eaea3b050b8de085acbf96949064e4ab`; typecheck `809ef3abe4a6d21938a073d6e19ae7a489347937b99131a3ee1ed12ce36dadb5`; build `41096ca3af34561b829788b56b7e1b706efff0ad3849814fe8b08a5df217ee35`; `npm test` `f93cc725dd257991889aa28dec4bf737d2b29be5128b0a5f1e6b35a696c7ad97`. Teste novo `b790017beff443456c8a56388dd83f86e15ea7ea6089857b3a28679e399e2b7b`.

Os testes positivos usam somente dados sintéticos, não comprovam latência ou continuidade em produção. O caminho selecionado no código local é uma mudança real do handler; nenhuma release deve incorporá-lo antes de revisão QA/arquitetura e prova operacional específica.

**Próximo vetor AC5:** provar 128+1 páginas pelo handler FD7 efetivo com um conjunto sintético autenticado e origem/checkpoint/journal coerentes antes e depois de `observeHead`, inclusive rejeição de cursor/root trocado. `jobs.token` é `UNIQUE` no schema pinado e a trigger `campaign_schedule_audit_no_replace` impede repetir `cancel` no mesmo intent pela escrita normal. O teste existente de 129 audits remove e recompõe a trigger temporariamente, usa gateway manual e fecha o contexto antes da mutação. Não atribuir a esse ensaio uma passagem pelo FD7. Uma fixture adversarial nova precisa materializar essa história, reconstruir a prova e recarregar contexto de forma autenticada; não relaxar o pin ou chamar a mutação de escrita operacional válida.

### File List

- `tests/data-unsubscribe-effective-selection-review.test.mjs` (contraprova independente da SQL pelo FD7 selecionado)
- `docs/qa/story-1-2-1-effective-selection-data-review-20261204.md` (este parecer)
- `docs/stories/1.2.1.story.md` (checklist, revisão e File List)
