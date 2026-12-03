# QA independente — domínio de preparação/publicação V2, 02/12/2026

Story 1.2/ADR019. **7/7 testes funcionais independentes PASS no Node 22.23.5**, após corrigir paginação de revalidação. [Hashes deste snapshot](schedule-materialization-v2-independent-20261202-hashes.json). O recorte aprova somente os comportamentos exercitados; não aprova ativação de produção, desempenho AC9 ou envio real.

## Achado corrigido

Uma preparação completa de 129 destinatários, seguida de alteração de dependência, falhava no segundo lote de revalidação. O primeiro pedido usava limite128 e produzia cursor autenticado com esse limite; o segundo mudava para1, invalidando o cursor. A contraprova reproduziu a falha em `ordered-index-v2.mjs/queryFor`. Dev preservou limite128 em todos os lotes e passou a recusar páginas que ultrapassem o alvo de revalidação. A página final retorna naturalmente apenas o restante da audiência; não são descartadas linhas autenticadas. O mesmo teste agora atravessa initial128 → batch1 → recertify → revalidate128 → revalidate1 → publish129, mantendo zero jobs visíveis até publish.

## Testes próprios e alcance

- Tenant, geração, instalação, owner, quota insuficiente e flags de provider/send divergentes recusam publicação de estágio certificado. Após restaurar os argumentos válidos, publicação ocorre uma vez.
- Mudança de email do owner ou tenant demo depois do stage impede uso do certificado em cache.
- Status de job preparado divergente impede publicação. Após publicação, processing continua consumindo quota; accepted/paused saem; queued volta a consumir. Auditoria independente dos contadores confere com a view física após cada transição.
- Cancelamento entre stage e publish preserva jobs privados, quota zero e ausência de marcador.
- Decisão preparada antes de uma mudança de dependência não pode ser aplicada com um receipt novo: `decision_changed`, sem job novo. Este teste representa intercalação entre transações, não concorrência simultânea entre processos.
- Preparação histórica sem certificado passa por certify/revalidate antes da publicação V2; publicação histórica existente continua visível e não ganha um segundo marcador.
- A fronteira129 acima permanece privada durante toda a revalidação.

Arquivo: `tests/qa-schedule-v2-domain.test.mjs`. Fixture compartilhada de dev: `tests/helpers/schedule-materialization-v2-fixture.mjs`. A fixture usa SQLite/gateway reais e raiz por transação, mas não supervisor, autoridade externa ou envio. Testes de recuperação dos contadores no relatório de dados são evidência separada; não são promovidos aqui a recuperação do certificado de publicação.

## Conferência de código

O reader exige receipt WeakMap original vinculado ao gateway e à raiz global atual, faixa completa, cardinalidade única e folha física/contagem. Tenant/actor/owner/demo, cancelamento, estado da campanha, aprovação, janela, quota e dependências são reavaliados. Argumentos produtivos de instalação/geração/owner vêm do anchor privado, não de HTTP. O tick automático não exige sessão HTTP ainda ativa: ele revalida o autor proprietário da intenção persistida; a autenticação de criação/alteração continua no domínio FD7.

Certificado JSON é dado autenticado, não autorização isolada. Publication scope transitório é emitido pela decisão privada e removido na mesma transação do header/marcador. Triggers exigem vínculos de header/validação e contadores exatos. Conteúdo/identidade dos jobs já vinculados é protegido pelos guards de aprovação e consentimento; as raízes de dependência selecionadas não incluem todos os campos de jobs e não substituem esses guards. Testes de ataque à captura anteriormente bloqueados não foram repetidos nem substituídos.

Contadores são dados de negócio cobertos pelo checkpoint; os deltas de visibilidade entram na quota global por intenção. Schema0012 preserva branch histórico da guarda de materialização e usa branch V2 sob validação/scope. `server/db.mjs` e runner fixam recursive_triggers=ON, requisito para manter deltas de REPLACE. Migração e auditoria integrais de bootstrap são trabalho separado; esta QA não certifica todos os escritores existentes.

## Limites materiais pendentes

**Ainda há O(N) no caminho atual.** `inspectScheduleMaterializationBaseline` chama validação completa de aprovação/audiência e COUNT da view; initial/recertify repetem isso ao aplicar sob transação de escrita. O verifier mantém `verifyMainCheckpointV2GatewayReadSet` com reconstrução integral. Publicação e lotes recorrentes já usam certificados/raízes/contadores, mas isso não elimina esses outros custos.

Falta ensaio específico stage/publish V2 com confirmação perdida → recovery-only → reabertura/retomada, demonstrando certificado, jobs e marcador únicos. Dev confirmou a lacuna e irá reutilizar a fixture do loader real. Seu resultado posterior precisa de revisão própria; não foi inferido dos testes de replay dos contadores.

O contexto operacional ainda mantém `activation-closed` quando não é fixture. Loader/selos e integração do timer são recortes separados. A revisão estática da captura SQL começou anteriormente, mas foi substituída por esta prioridade sem novas contraprovas ou aceite final da captura.

## Execução

`docker run --rm --network none --pids-limit 32 -v /Users/pedroaugusto/Documents/Pedro/Emails:/workspace:ro -w /workspace node:22.23.5-bookworm node --test --test-concurrency=1 tests/qa-schedule-v2-domain.test.mjs`

Log final `/tmp/posta-qa-schedule-v2-domain-final.log`: sete PASS, zero falhas/skips, duração58,18s. O caso129 levou45,38s com construção da fixture e várias operações. São durações do ensaio funcional, não p99/latência por tick nem benchmarkAC9; não houve workload concorrente10k/15k. Log da falha original: `/tmp/posta-qa-schedule-v2-domain.log`. Biome do novo teste PASS. Gates amplos não foram duplicados durante edições paralelas; os relatórios de dev/dados mantêm suas evidências separadas.

Nenhuma AWS, entrega real, implantação ou seleção produtiva foi executada.
