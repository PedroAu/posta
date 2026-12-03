# Correção dirigida — fixture de saída da manutenção

Data: 03/12/2026. Atribuição do coordenador após gate geral. Somente código de teste alterado.

## Causa e correção

As falhas 1053 e 1055–1060 de `/tmp/posta-gate-test-20261203.log` terminavam na construção de `createMaintenanceExitCore`, em `tests/helpers/maintenance-exit-kernel-fixture.mjs:47`, com “Catálogo indisponível”. A construção exigia último registro de migração0015, enquanto a checagem interna de resume já exigia schema0018. Os dois arquivos de teste aplicam o catálogo completo atual, cuja última migração é0018. Portanto os cenários não chegavam à operação que pretendiam verificar.

A fixture agora declara `FIXTURE_SCHEMA_VERSION = "0018"` e usa essa mesma constante nas duas verificações. A aceitação continua exata: não foi introduzida faixa de versões, descoberta automática da versão aceita ou exceção por erro. Foram preservadas as checagens de validade do banco, ausência de migrações pendentes, ledgerCompatibility, namespace, autenticação, fence/evidências e a recusa de callbacks em produção. Nenhum módulo de produção foi alterado.

## Validação

- Node22.23.5/Linux, Docker sem rede, concorrência1: **10/10 PASS**, sem skips, 5,220s. Log `/tmp/posta-qa-maintenance-exit-0018.log`.
- Node25.8.1 do host, mesmo ambiente de runtime do gate original: **10/10 PASS**, sem skips, 5,050s. Log `/tmp/posta-qa-maintenance-exit-0018-host.log`.
- Biome do arquivo alterado: PASS.

Arquivos dirigidos: `tests/maintenance-exit-core.test.mjs` e `tests/maintenance-exit-closed.test.mjs`. Os resultados incluem requisitos externos obrigatórios, recusa de produção, rollback da auditoria/estado antes do commit, incerteza após commit, tentativa incerta bloqueando saída e ausência de autorização pela consulta de auditoria. Não foram enfraquecidas asserções para obter os resultados.

## Limites e rastreabilidade

A fixture é explicitamente um modelo antigo e inseguro de callbacks usado para testar comportamento histórico. Sua correção não implementa autoridade operacional nem autoriza saída real da manutenção. Os callbacks e seus booleanos não são prova de supervisor/fence externo. Não houve envio, AWS, implantação, suíte geral duplicada ou repetição/adaptação da ação anteriormente bloqueada por revisão automática.

O hash anterior deste helper (`79208a3e17ddb64bf8cb8d1e99eaefc9044809b18ec0936c4c9478af7269bd41`) permanece nos manifestos históricos da candidata0018 e sua revisão. O novo hash é `2f39d89f399f2ee2eb249eedad991c5fca7e875c19812ff0e379389100601e30`. Esta correção é posterior àqueles snapshots; não houve reescrita da evidência histórica. Gates gerais convergidos permanecem sob coordenação do parent.

File List: `tests/helpers/maintenance-exit-kernel-fixture.mjs`; este relatório; `docs/qa/maintenance-exit-fixture-0018-20261203-hashes.json`; bloco próprio da Story1.2.
