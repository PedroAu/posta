# QA independente — publicação0018 e controle autenticado

Data:03/12/2026. Freeze recebido antes da execução. **17/17 testes PASS**, sem skips/falhas, Node22.23.5/Linux, concorrência1,89,424s. Biome do teste QA PASS. Oito hashes do handoff conferidos antes/depois. Nenhum defeito confirmado; nenhuma produção alterada por QA.

## Contraprovas próprias

`tests/qa-publish-control-reproof-0018.test.mjs` acrescenta dois cenários com gateway real da fixture:

1. Ausência comprovada no preparo, seguida de INSERT normal da linha draft/version0: oracle e aplicação da decisão antiga recusam. Nova decisão tem authorityId diferente e publica version1.
2. Controle existente draft, seguido de `UPDATE entities SET data=data`: o conteúdo permanece idêntico, mas o trigger real incrementa a versão de controle. A decisão antiga recusa mesmo com conteúdo/estado draft preservados. Novo preparo prende a nova versão e a publicação incrementa uma única vez.

Em ambos, as recusas deixam jobs invisíveis, quota0, runtime/marker/scope/operações de controle vazios. A publicação nova gera um único marker, três jobs visíveis/quota3, nenhuma operação de controle e raiz confirmada pelo rebuild integral. A ausência inicial usa o helper do autor, provisionado antes de gênese/captura com restauração do catálogo exato; não autoriza apagar controles no runtime.

## Casos repetidos

Cinco de domínio0018 (presença/ausência, oracle completo, rollback/retry, ABA, estados proibidos/NULL/overflow, MAX_SAFE−1 e catálogo alterado), três operacionais0018 (normal, lost-confirm/recovery, FD6 revogado após reserva), três do fastpath legado e quatro da QA anterior (incluindo fallback0017, cancelamento e scope encerrado). Total com os dois novos:17.

Confirmação perdida exige recovery e não duplica marker/incremento. Revogação depois da reserva mantém versão/status anteriores, quota0 e nenhum runtime/marker/scope; jobs permanecem staged. As provas do controle ocorrem antes e depois da reserva. Os testes interceptam SELECT/JOIN explícito do histórico e integrity_check para verificar que a publicação0018 não os executa nesse trecho.

## Ordem de triggers e provas

O catálogo inteiro0018 precisa corresponder ao pin compilado;0016 mantém pin próprio e0017 continua fallback. O reader prova singleton ou ausência completa da relação física tipada sob o root atual. Na presença exige tenant/campaign exatos, draft e versão inteira segura abaixo de MAX_SAFE. O OLD inteiro, inclusive ausência, fica preso à decisão privada e ao identificador da operação; é relido/comparado na aplicação, fechando ABA por versão.

A escrita fixa não mudou: scope, header published, runtime, marker, remoção do scope. O oracle incorpora o efeito real de campaign_queue_state_runtime_insert: inserção version0/queued quando ausente ou OLD→NEW com incremento único quando presente, sem campaign_queue_control_operations. Na execução operacional, o gateway compara quantidade, tabela, kind e bytes de cada evento **na mesma posição** por `assertCompactCapturedChangesV2`, antes da atualização dos compromissos. Os testes normais/lost-confirm passam por essa comparação ordenada; não foi substituída por comparação de saldo líquido.

O hash do catálogo descreve nomes/SQL, não a ordem histórica de criação dos triggers. Assim, a prova da sequência observada vem do runtime/catálogo ensaiados e da comparação efetiva de eventos; hash sozinho não deve ser apresentado como garantia universal de ordem de triggers. Uma sequência divergente deve falhar fechada na comparação. QA não reordenou nem alterou internals de captura/ledger.

## Limites

Os dados e autoridades dos testes são sintéticos. Nenhum envio, seleção de geração ou implantação foi executado. Catálogo alterado recusa o perfil; a relação de estados compactos continua completa/limitada64 e exige revisão ativa única. As consultas internas SQLite são justificadas pelo catálogo e guardas revisados; a instrumentação de prepare não mede IO de páginas ou custo completo. Nenhum benchmark foi executado por QA, sem alegação de melhora de latência ou aceiteAC9.

O índice novo afeta raízes/catálogo de índices em0017/18 e requer reconstrução/cópia e vínculos administrativos adequados. Plano selado permanece alvo0013; a seleção produtiva não foi ampliada por este recorte. Gates gerais convergidos e medidas HTTP permanecem separados.

Log:`/tmp/posta-qa-publish-control-0018.log`. Comando:`docker run --rm --network none --pids-limit 32 -v /Users/pedroaugusto/Documents/Pedro/Emails:/workspace:ro -w /workspace node:22.23.5-bookworm node --test --test-concurrency=1 tests/qa-publish-control-reproof-0018.test.mjs tests/schedule-publish-0018.test.mjs tests/schedule-publish-0018-operational.test.mjs tests/schedule-publish-fastpath-v2.test.mjs tests/qa-schedule-publish-fastpath-v2.test.mjs`.

Nenhuma ação antes bloqueada por revisão automática foi repetida/adaptada. File List QA: teste próprio, este relatório, `docs/qa/publish-control-independent-20261203-hashes.json`, bloco QA da Story1.2.
