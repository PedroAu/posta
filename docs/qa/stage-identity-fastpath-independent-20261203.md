# QA independente — identidade A nos fastpaths initial/batch0018

Data:03/12/2026. Revisão após freeze de @data-engineer. **13/13 testes PASS**, sem skips/falhas, Node22.23.5/Linux, concorrência1,85,234s. Biome do teste QA PASS. Nove hashes do handoff conferidos antes/depois. Nenhum defeito confirmado neste recorte; nenhuma fonte de produção alterada por QA.

## Contraprova própria

`tests/qa-stage-identity-reproof-0018.test.mjs` usa catálogo canônico0018, compactação validada e gateway V2 original. Prepara uma decisão initial e confirma sua seleção no fastpath. Em outra transação normal pelo gateway, revoga a aprovação. A permanece byte a byte igual. A decisão anterior é recusada com o recibo antigo e com recibo novo; novo preparo também é recusado. Jobs, staging, tentativa automática, scope e purpose permanecem vazios; o rebuild integral confirma a raiz após a revogação. Assim a identidade referencial não substitui a aprovação ou autoriza escrita por si só. Esse caso é de domínio local, não simula sozinho uma reserva remota concorrente.

## Regressões repetidas

- Quatro casos operacionais0018: catálogo integral/extra trigger recusado, leitura A pré/pós reserve, perda de confirmação e recuperação sem segundo lote, revogação FD6 no reproof impedindo writes.
- Três casos de readset/domínio: TEXT/BLOB, ausência completa, NULL/afinidade/root errado recusados, multiplicidades históricas; audiência3 e129 com oracle independente de linhas, rollback/retry, jobs invisíveis e reconstrução da raiz.
- Cinco casos legados initial0016/0017: perfis anteriores, leitura do parent histórico antes/depois reserve, lost-confirm/recovery e recusa por perda de scope.

No teste129 foram observadas nove consultas A (incluindo rollback/retry), maior linha tipada50bytes, payload histórico12785bytes. No teste3 foram três consultas A/50bytes contra payload1253bytes. Esses números medem colunas retornadas e consultas explicitamente interceptadas; não são medição de páginas/disco, throughput ou latência HTTP. Nenhum benchmark foi executado por QA.

## Revisão do contrato

O perfil0018 compara hash do catálogo de negócio inteiro com o alvo compilado da migração, separando objetos internos previamente reconhecidos cuja validade pertence ao gateway. A revisão não exercitou alterações em internals de captura/ledger. Extras de negócio/índices/triggers não entram silenciosamente no perfil. Perfis legados continuam com seus pins próprios; batch0017 permanece sem promoção automática.

O índice A usa a infraestrutura tipada/HMAC/multiplicidade. O reader exige faixa completa, singleton de multiplicidade1 e id/tenant/campanha exatos. O booleano identityParent é calculado a partir do catálogo e guardado na decisão privada, com revalidação antes de aplicar. A é provada já no preparo e novamente sob a transação de escrita. B, sua validação ativa, raízes de dependência, purpose, members/consentimento, IDs/tokens, contadores/quota e scopes continuam exigidos. Writers/oracle não alteram A nem a revisão histórica.

A FK job approvals aponta A na0018. As guardas de negócio pinadas selecionam CASE compacto com scope; não criam B nem percorrem sua FK de criação. Sem perfil0018 os paths legados preservam a prova histórica. A interceptação de prepare confirma ausência de SELECT/JOIN explícito da revisão nos steps exercitados; consultas internas de triggers/FK são sustentadas pela análise do catálogo exato e CASE, não por uma medição independente de IO SQLite. O teste SQL inconsistente acrescentado pelo autor ao arquivo da migração não foi reexecutado nesta rodada QA; a revisão da migração anterior permanece histórica e distinta.

## Limites e promoção

Publish0018 continua full fallback. Bootstrap/recovery e leitores legados ainda fazem auditoria integral. O índice novo muda indexCatalogHash/root e só aparece nas fixtures provisionadas antes da gênese; não foi anexado a geração operacional aberta. Plano administrativo selado permanece com target0013, sem seleção/migração produtiva0018 neste recorte. Provas operacionais usam autoridades/diagnóstico sintéticos, sem envio real. AC9, benchmark com sondas reais, plano selado e admissão permanecem pendentes.

Comando: `docker run --rm --network none --pids-limit 32 -v /Users/pedroaugusto/Documents/Pedro/Emails:/workspace:ro -w /workspace node:22.23.5-bookworm node --test --test-concurrency=1 tests/qa-stage-identity-reproof-0018.test.mjs tests/stage-revision-identity-fastpath-v2.test.mjs tests/stage-revision-identity-readset-v2.test.mjs tests/stage-initial-fastpath-v2.test.mjs`.

Log:`/tmp/posta-qa-identity-fastpath-0018.log`. Nenhuma ação antes bloqueada por revisão automática foi repetida/adaptada; nenhuma suíte geral duplicada. File List QA: teste próprio, este relatório, `docs/qa/stage-identity-fastpath-independent-20261203-hashes.json`, bloco próprio da Story1.2.
