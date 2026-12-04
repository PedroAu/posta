# Story 1.1.2 — QA independente do manifesto e oráculos V0 sintéticos

Data: 04/12/2026. Revisão do commit `e682d30` em worktree isolada, antes da integração local. Escopo: manifesto de evidência, hashes de fixture/inventário/CSV, recusas de `meta`/estados sem política, privacidade e limite da origem P1. Nenhuma leitura do banco real, AWS ou envio.

## Pareceres separados

| Gate | Decisão QA | Alcance |
| --- | --- | --- |
| Integrar exatamente o manifesto, harness de teste, testes e documentação V0 deste commit na árvore local | **GO/PASS** | O manifesto fixa somente entradas sintéticas, declara `planSealed:false` e mantém `migrationSourceEligible`, `activationPermitted`, `ack` e `send` falsos. O harness recusa estados fora das seis amostras explícitas sem publicar bytes. |
| Promover Story 1.1.2 a `Ready`, selar plano V0→0018 ou aceitar AC1–6 | **BLOCK** | V02/V06/V08/V10 são parciais; faltam política por valor/campo, conversor, plano selado, protocolo administrativo e matriz de concorrência/crash/rollback/reabertura. A Story permanece `Draft`. |
| Qualificar P1 real como origem, criar baseline, selecionar geração, ACK ou envio | **BLOCK** | A igualdade do catálogo P1 com a fixture não prova igualdade das linhas, ausência de head/journal, contenção, frescor ou autoridade. O P1 segue `migrationSourceEligible:false`. |

## Verificações independentes

- SHA-256 dos bytes versionados conferidos: fixture `7e931d95f31383a300d5d4034555366e385838a56b3e2e26ac4ab028d4e7ed82`, inventário `4b5ad23f381c4e6823c4e708c51346ba438b75cbfdfd7e1c663db9f0b41e9d38` e CSV 53 colunas `c2aafce64cbdb94016c965c89cec2d76c727ac2680c0c628475dd535e6eab10b`. Os três coincidem com o JSON. O teste V02 também compara o pin de catálogo V0 e o destino 0018 ao inventário e re-hasheia as 18 migrations locais.
- O manifesto se identifica como `POSTA_LEGACY_V0_SYNTHETIC_EVIDENCE_V1`, `sourceRowsObserved:synthetic-fixture-only`, `planSealed:false`; não tem schema de plano selado ou source manifest V1. A classe `LEGACY_UNANCHORED` é apenas classificação da fixture exata com `state:UNKNOWN` e todos os gates falsos, inclusive após sessão futura/chave de assinatura falsa.
- `inspectSyntheticV0` compara catálogo, tipos/colunas, storage classes SQLite, cobertura 53/53 e seis amostras `meta.key`, `contacts.status`, `jobs.status`, `entities.kind`, `job_feedback.status`, `provider_events.type`. Valor inesperado ou amostra ausente resulta `UNKNOWN`/`fixture_value_unmapped`, sem fallback elegível. Contraprova QA adicional trocou **cada uma das seis amostras**, uma por vez: **6/6 recusas**, gates falsos e somente chaves de resposta limitadas.
- A saída contém códigos de razão, classe, estado e booleans fechados; não devolve linha, token, chave, email ou valor desconhecido. O teste do autor injeta `secret@example.invalid` e verifica que o texto não aparece. Os bags tipados geram contagens/hashes, sem bytes de linha na resposta. Isso é privacidade no harness sintético, não auditoria de logs ou dados P1.
- O diff não altera `server/`, `scripts/` ou `infra/`, não materializa destino e não consulta P1. A documentação distingue explicitamente digest de **catálogo** P1 da evidência de conteúdo/autoridade; `legacy_schema_unmapped` do P1 verifica apenas nomes V2 e não prova classe V0 admissível.

## Gates e ordem temporal

No Node `v26.14.0`, repeti `node --test tests/legacy-v0-synthetic-harness.test.mjs tests/qa-legacy-v0-storage-bag-oracles.test.mjs`: **12/12 PASS**, zero skips. A contraprova QA inline de seis mudanças também passou **6/6**. `git diff --check c181766..e682d30` passou. Conferi os logs do autor: `npm test` registrou **2.350 testes, 2.204 PASS, 146 skips, zero falhas**; lint final registrou seis infos, zero erros e nenhum fix.

O `npm test` terminou **antes** do último endurecimento que passou a recusar amostra ausente no harness; o próprio relatório do autor diz que, depois dele, apenas os testes focados 12/12 e lint foram repetidos. Assim, a suíte ampla é evidência do checkpoint anterior, não do byte final `e682d30`. O teste focado final e a contraprova QA exercitam a alteração posterior. Typecheck/build constam do gate do autor, sem mudança em código de produção; não os tratei como prova de conversão ou P1. Não repeti suíte ampla porque o risco novo é restrito a esse oráculo de teste e foi coberto pelas verificações dirigidas.

## Próxima evidência necessária

@data-engineer/@architect/@po precisam fechar política por campo/valor, credenciais/sessões e baseline administrativo sem predecessor autenticado. Antes de `Ready`/ACs, implementar plano V0→0018 selado, comparação independente de transformação, ensaios de crash/reconciliação e prova da origem contida em pacote separado. Os casos V02/V06/V08/V10 aqui são **parciais** e não os substituem.

**File List QA:** este parecer e `docs/stories/1.1.2.story.md` (seção `QA Results` apenas). O Status `Draft` e checklist de implementação permanecem intactos. Sem AWS, push, migração, seleção, ACK ou envio.
