# Story 1.1.2 — fronteira do oráculo V07 sintético

**Decisão arquitetural:** GO para implementar e testar somente um oráculo de **fixture V0** sobre `contacts`/`suppressions`; BLOCK para política operacional, plano selado, conversor, baseline, P1 elegível, seleção, agenda e envio. A Story 1.1.2 permanece `Draft`. Esta decisão deriva do V07 da [matriz adversarial](../qa/story-1-1-2-v0-adversarial-matrix-candidate-20261204.md), do [mapa por coluna](../qa/story-1-1-2-v0-column-contract-candidate-20261204.md) e do [contrato de baseline sem histórico autenticado](contrato-candidato-baseline-legado-v0-story-1.1.2-20261204.md).

## Recorte verificável

1. Em SQLite descartável criado de `tests/fixtures/legacy-v0.sql`, exigir classe efetiva `integer` para `contacts.consent` e valor 0/1. O oráculo existente já recusa outra classe; o vetor novo deve recusar `2` e `-1`, que continuam inteiros válidos para o DDL. A recusa é de **valor sem política nesta fixture**, não julgamento de todos os registros históricos possíveis.
2. Cotejar por `(tenant,email)` a linha `contacts.status='unsubscribed'` da amostra com a linha de `suppressions` da amostra. Falta, troca de tenant/email ou linha adicional sem mapa explícito retorna `UNKNOWN` e código de motivo fixo, sem devolver endereço ou conteúdo. Uma supressão sem contato **pode ser histórica e legítima**; o resultado `UNKNOWN` significa que este contrato sintético não sabe tratá-la, não que deva ser apagada. Não impor como regra global pareamento 1:1 ou equivalência `consent=1` ⇔ permissão de envio.
3. Antes/depois de cada leitura e variante, comparar os bags tipados das dez tabelas com os oráculos já existentes. O resultado público contém somente classe e razões de allowlist, nunca linha, email, token, senha, chave, SQL ou payload. A fixture íntegra pode continuar `LEGACY_UNANCHORED` com `operational_policy_pending`; todas as variantes sem mapa são `UNKNOWN` e todos os gates de migração/ativação/ACK/envio permanecem falsos. O teste não cria destino 0018 nem toca uma cópia persistente.

Os testes negativos devem alterar um fator por vez: `consent` inteiro fora 0/1; contato `unsubscribed` sem supressão; supressão com `(tenant,email)` divergente; supressão adicional sem contato. Conferir que catálogo e `foreign_key_check` ainda passam quando aplicável, para demonstrar a lacuna sem atribuí-la a DDL/FK. Um teste positivo verifica somente a amostra exata e o bloqueio operacional mantido. QA independente deve tentar uma variante que o oráculo do autor aceite indevidamente.

## Limite de confiança

O CSV de 53 colunas é endereço candidato: as 30 `P` só podem ser comparadas depois da admissão da **linha inteira**; as 20 `D` ainda não têm disposição operacional por valor, e as três `H?` de `sessions` são credenciais históricas. `meta.signing_key` V0 fica fora do `meta` operacional; `users.password`, jobs, eventos e demais grupos não ganham política por este teste V07. Preservar supressão e reclamação histórica não cria consentimento atual, aprovação, job enviável ou identidade SNS.

O Snapshot P1 teve catálogo igual ao da fixture, mas o próprio registro observou `liveSourceAdvanced:true`, `authorityAuthenticated:false`, `freshnessUnknown:true` e `migrationSourceEligible:false`. Catálogo igual não prova linhas, épocas, writers, WAL/SHM ou custódia. Um plano V0 selado depende de inventário permitido da **nova fonte contida**, política de credenciais/estados aprovada, recibos tipados por disposição, decisão administrativa de baseline, autoridade/testemunho e testes de crash/reconciliação. Não preencher plano V1, head ou predecessor com hashes sintéticos.

## Gate desta decisão documental

Na worktree isolada baseada em `0872b11`, links locais e `git diff --check` passaram. `npm run lint` passou com seis infos e zero erros, `npm run typecheck` e `npm run build` passaram, e `npm test` terminou com 2.356 testes, 2.210 PASS, 146 skips e zero falhas. Os logs locais em `/private/tmp/posta-v07-arch-{lint,typecheck,build,npm-test}-20261204.log` têm SHA-256, na mesma ordem, `53aa3fa1cfa3bcda5679d89b8af59d5bdbcf515bc432b7badb76e9950e6ee3d4`, `809ef3abe4a6d21938a073d6e19ae7a489347937b99131a3ee1ed12ce36dadb5`, `17be72c344e6f511efae7f7812f102e25db52ba7fa807e0abc4ef784f28fc4f9` e `e2fbb3f3232e368112637b41320af3a52e2663baef33b1e1fc2c31108fae280a`. Esta nota só muda documentos; esses gates verificam a base anterior, não o oráculo V07 em desenvolvimento na worktree @data-engineer.

## File List

- `docs/architecture/story-1-1-2-v07-fixture-gate-20261204.md`
- `docs/stories/1.1.2.story.md`
