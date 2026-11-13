# Revisão parcial de segurança — Story 0.5

**Data:** 2026-11-04  
**Papel:** QA independente  
**Veredito:** FAIL para integração/conclusão; a story permanece InProgress.  
**Escopo:** primitivas locais, providers/autoridades simulados, SQLite em memória. Sem HTTP, envio, rede ou dados operacionais.

**Atualização de concorrência:** após os testes e reproduções, `server/intake/spool-store.mjs` mudou de `672434f0a069b2cbd0406cea4201d4ec1ba91563d91b3d132f134bdcbfe5f62e` para `aa822b76fc004dd50bc5612f5c6e375661bd9fb196e50379f5c219b8119f318c`. Os achados e resultados abaixo se referem exclusivamente ao primeiro hash; a versão posterior precisa de nova revisão e testes antes de qualquer conclusão sobre sua situação.

## Achados

### HIGH — QA-KEY-01: separação de material entre propósitos não é verificada

A ADR-011 §2 exige chaves de 32 bytes independentes entre `payload`, `index` e `dedup`, ou derivação HKDF com separação de domínio. `createSpoolStore` consulta `activeWrite` para `dedup` e `payload`, mas só verifica tamanho e os booleanos do atestado. Com um provider de teste que retorna os mesmos 32 bytes para ambos os propósitos e um verificador falso que retorna `valid=true`, `materialUnique=true`, `continuity=true`, `persist` retorna `persisted`. A reprodução usou nonce inicializado e SQLite `:memory:`; não expôs chave ou dados reais.

Isso demonstra que as primitivas **não aplicam a separação nem testam a vinculação do material ao atestado**. O provider e verificador são dependências confiáveis no desenho atual, e nenhum uso por HTTP ou exploração operacional foi demonstrado. Antes de integrar, exigir contrato verificável para material por propósito (ou derivação separada), cobrir material igual e assegurar que o fake não seja habilitado no caminho operacional.

### HIGH — QA-KEY-02: material de payload pode ser trocado sob a mesma identidade

Em outra fixture, o provider entregou material A com `keyId=payload` e `epochId=e`, e a primeira intenção foi persistida. Em seguida entregou material B sob os mesmos `keyId`, `epochId` e prova simulada; a segunda intenção também retornou `persisted`. Ao ler a primeira com `readById` retornando B, o resultado foi `envelope authentication failed`.

A âncora implementada para chave de deduplicação não existe para o material de payload. O núcleo não fornece ao verificador um compromisso verificável do material recebido; por isso, a propriedade de identidade/imutabilidade em ADR-011 §41 depende inteiramente da autoridade externa ainda não implementada. Essa troca não demonstrou exposição de plaintext, mas pode tornar histórico indisponível e resultar em quarentena. Antes do uso, ligar material, ID, época e prova por mecanismo independente e cobrir troca, restore, clone, chaves antigas e indisponibilidade. Não registrar chaves ou provas em logs.

## Limitações estruturais já reconhecidas

- `createBarrieredIntake` é opcional; factories de spool e replay ainda aceitam conexões e callbacks diretamente. `transaction-guard` não está ligado a todos os commits nem é uma autoridade externa.
- Checagens de fence antes e depois de commit não provam retenção irrevogável do lock durante o commit. A composição e a verificação externa da ADR-013 continuam pendentes.
- A barreira e o spool mantêm `clean=false`; não há checkpoint de reconciliação com geração/high-water ou cutover. Isso é fail-closed, não recuperação pronta.
- Nonces são reservados com transação própria, mas continuidade após restore/clone depende da autoridade externa. Os testes com fake não demonstram unicidade global nem EIO físico.
- Replay usa dois commits separados, com marcador idempotente no banco principal; schema, proteção de filesystem, fencing e SNS reais não estão integrados. O lock injetado nos testes não comprova exclusão em host ou outros processos.

## Testes realizados

`node --test tests/intake-u64.test.mjs tests/intake-envelope.test.mjs tests/intake-spool-store.test.mjs tests/intake-replay.test.mjs tests/intake-recovery-barrier.test.mjs tests/intake-transaction-guard.test.mjs`: **47/47 PASS**, zero skips. Dois experimentos adicionais em `:memory:` reproduziram QA-KEY-01 e QA-KEY-02. Nenhum resultado de teste da suíte prova integração ou operação real.

## Hashes SHA-256 dos arquivos revisados

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/transaction-guard.mjs` | `659f3a02aa6f536a819386aa22f63701ef0ebe9f3c69cd4620beab3c485a81eb` |
| `server/intake/recovery-barrier.mjs` | `e8252f83269f9611a97a69fed0affc7daf43bfc30af4486f9ecb1777944803a7` |
| `server/intake/spool-store.mjs` | `672434f0a069b2cbd0406cea4201d4ec1ba91563d91b3d132f134bdcbfe5f62e` |
| `server/intake/replay.mjs` | `09159849c7719f67fd9d7a548b48d2d936dbae0781c64e75c8d87572f33782e7` |
| `server/intake/envelope.mjs` | `9eb48c6744a3584844621c236bb07f5e2fc7ace212b9ebed63c42789fb4e1189` |
| `server/intake/u64.mjs` | `c9a1c5144e2da35c1c2695df45f604d4655e334cd1b0925ce8ed18dc004b1306` |
| `tests/intake-spool-store.test.mjs` | `6cd437d7c792b3a78230f9e4f431be2b9b61bb2b4ffd19c7b7a8884a28bdc819` |
| `docs/architecture/decisions/ADR-011-spool-core-contract.md` | `e67bbe9971a702a097e594c8ecf84600335c95f845ab82cd6712b1f5cc4e9bad` |

Este documento é revisão parcial e não substitui gate formal. A validação deve ser repetida sobre os bytes finais após cada correção.
