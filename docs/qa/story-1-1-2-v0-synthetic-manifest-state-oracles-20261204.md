# Story 1.1.2 — manifesto sintético e recusas de estado V0

Data: 04/12/2026. Escopo: somente `tests/fixtures/legacy-v0.sql` e inventário local versionado. A Story 1.1.2 permanece **Draft/NO-GO**. O JSON `story-1-1-2-v0-synthetic-evidence-manifest-20261204.json` fixa SHA-256 de fixture, inventário e CSV de 53 colunas, digest do catálogo V0, pin do catálogo 0018 e contagem das 18 migrations. Ele registra `planSealed:false` e todos os gates operacionais falsos. É um **manifesto de evidência sintética**, não o plano V0→0018 selado do AC2, não um source manifest V1 e não uma declaração de baseline.

## Oráculos adicionados

O harness de teste passou a distinguir catálogo/tipos iguais de **valores ainda sem política**. Para a classe fixture-only `LEGACY_UNANCHORED`, exige presença e confronta apenas seis amostras explícitas já presentes na fixture: `meta.key=signing_key`, `contacts.status=unsubscribed`, `jobs.status=suppressed`, `entities.kind=campaigns`, `job_feedback.status=complained` e `provider_events.type=Complaint`. Chave `meta` extra ou ausente, job `queued`, contato `subscribed` ou feedback `delivered` retornam `UNKNOWN` com código `fixture_value_unmapped`, sem revelar seus bytes e com `migrationSourceEligible:false`, `ack:false`, `send:false`. Esses valores podem ser históricos legítimos; o oráculo os recusa por **falta de mapa aprovado**, não os declara inválidos no produto. O teste V03/V05 ainda admite na cópia sintética sessão com expiração futura e valor falso de `signing_key` como evidência histórica, sem migrá-los.

Os testes cobrem parcialmente V02, V06, V08 e V10 da [matriz adversarial](story-1-1-2-v0-adversarial-matrix-candidate-20261204.md). Não cobrem todas as chaves `meta`, combinações de estado, payload JSON, associação entre tenants, conversão, plano, tentativa, crash ou autoridade. O classificador está em `tests/helpers` e não é caminho de produção.

## Fronteira P1 observada

O [P1 diagnóstico](source-p1-execution-20261204.md) observou `userVersion=0`, `applicationId=0`, snapshot/restore íntegros e `legacy_schema_unmapped`; esse último resultado verifica somente três nomes V2. `head:null` é saída deliberada e `liveSourceAdvanced:true` compara metadados DB/WAL/SHM. A [comparação local](source-p1-catalog-local-match-20261204.md) igualou o digest de **catálogo** ao da fixture, sem ler linhas reais. Nada disso classifica o conteúdo como V0 elegível, atesta ausência de head/journal, quiescência, frescor ou autoridade.

Para fechar o mapa antes de `Ready`, faltam: inventário permitido de linhas e valores da fonte **nova e contida** por tabela/coluna/estado/chave, prova física de DB/WAL/SHM e exclusão contínua de writers, política por valor para `D`/`H?`, credenciais/sessões, plano selado e decisão administrativa de baseline sem predecessor autenticado. Esta etapa não solicita nem executa consulta pós-P1, AWS ou inspeção da cópia privada; eventual acesso ao host requer pacote e autorização próprios. Mesmo um novo inventário de linhas não substitui contenção, custódia e decisão de autoridade.

## Reprodução

Comando focado: `node --test tests/legacy-v0-synthetic-harness.test.mjs tests/qa-legacy-v0-storage-bag-oracles.test.mjs`. Os testes usam apenas SQLite em memória e arquivos versionados. O manifesto é conferido por hash contra os bytes locais. Nenhuma transformação ou seleção é exercitada.

Em Node `v26.14.0`: testes focados **12/12 PASS**; `npm run lint` PASS com seis infos preexistentes; `npm run typecheck` PASS; `npm test` **2.350 testes, 2.204 PASS, 146 skips, zero falhas**; `npm run build` PASS; `git diff --check` PASS. A primeira execução focada encontrou apenas o nome errado da propriedade local `sourceCatalogSha256` no teste do manifesto; corrigido e reexecutado com 12/12 PASS. Após a suíte ampla, o oráculo foi endurecido para recusar amostra ausente; os testes focados 12/12 e lint foram repetidos, sem repetir a suíte ampla para essa correção restrita ao harness de teste. Nenhum gate testa uma conversão V0 ou qualifica P1.

### File List

- `tests/helpers/legacy-v0-synthetic-harness.mjs`
- `tests/legacy-v0-synthetic-harness.test.mjs`
- `docs/qa/story-1-1-2-v0-synthetic-evidence-manifest-20261204.json`
- `docs/qa/story-1-1-2-v0-synthetic-manifest-state-oracles-20261204.md`
- `docs/stories/1.1.2.story.md`
