# Story 0.5 — revisão independente da instrumentação transacional

**Data:** 05/11/2026  
**Resultado:** FAIL parcial — propriedade da transação em falha; não é gate operacional.  
**Escopo:** SQLite em memória, locks e autoridades de teste. Nenhum banco operacional, provedor ou endpoint foi acessado.

## Achado — rollback de transação pertencente ao chamador

`assertMaterialKeys` em `server/intake/spool-store.mjs` executa `ROLLBACK` no catch sem comprovar que iniciou a transação. O runner padrão chama `BEGIN IMMEDIATE` antes de seu próprio try; o guard injetado também recusa conexão que já esteja em transação antes de iniciá-la. A exceção chega ao catch externo, que desfaz a transação pré-existente do chamador. Catches equivalentes no spool e replay têm o mesmo padrão e precisam ser auditados.

**Reprodução independente:** instanciei store sintética em `:memory:`, criei tabela `marker`, executei `BEGIN IMMEDIATE; INSERT INTO marker VALUES(1)` e então chamei `persist` com intenção sintética válida. A função retornou `key material binding unavailable`, mas `db.isTransaction` tornou-se `false` e a tabela tinha zero linhas. Portanto, uma chamada que falha por transação já aberta desfaz mutação alheia. Não há evidência de ocorrência no fluxo HTTP nem integração operacional dessas primitivas.

**Correção recomendada:** o runner ou guard que efetivamente adquiriu a transação deve ser o único responsável por revertê-la; remover rollback incondicional dos catches externos e garantir que falha antes de `BEGIN` não altere a transação chamadora. Testar spool e replay com transações preexistentes em ambas as conexões, falha de início, falha dentro da transação e perda de fence depois do commit. Preservar estado incerto para commits potencialmente realizados e nunca afirmar rollback após commit confirmado.

## Cobertura e limites

`node --test tests/intake-{envelope,spool-store,replay,recovery-barrier,transaction-guard}.test.mjs`: **63/63, exit 0, sem skips**. Os testes existentes exercitam capacidades inválidas, perda sintética de fence antes/depois do commit e transações de persist/replay, mas não cobriam a reprodução acima. O runner aceita callback injetado e sua execução correta pressupõe composição confiável. Schema/abertura e o diagnóstico usam operações próprias; as primitivas continuam diretamente acessíveis e o runner é opcional. Estas observações não comprovam exclusão entre processos, durabilidade física, autoridade externa, checkpoint, ACK ou saída de manutenção. O teste do guard após commit evidencia resultado incerto, não desfaz o efeito confirmado.

## SHA-256 dos bytes revisados

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/transaction-runner.mjs` | `4e17942323da5c60ed66686314749da8e68b98fd72685e438c59042a5956cc33` |
| `server/intake/transaction-guard.mjs` | `659f3a02aa6f536a819386aa22f63701ef0ebe9f3c69cd4620beab3c485a81eb` |
| `server/intake/envelope.mjs` | `15a44614917c086c7816785f2b12bfaec4985271c144f143b4daec53381ec535` |
| `server/intake/spool-store.mjs` | `67fd40298a64d41d79adc78c7cf391114697296f289ed0a47eae9c80d7a2cbff` |
| `server/intake/replay.mjs` | `735ee0cd3a2412f1035887d38845d00de8f0f3b768eae2b9787d9d44db999f77` |
| `server/intake/recovery-barrier.mjs` | `ff11f46e12af1885fbc70671f7cb4497a6418e7956a993c68cc4ecc5f6b5384b` |
| `tests/intake-transaction-guard.test.mjs` | `b0671ec97e914d7e6b30faa354798f932fe2f551395e3add6852d43e4ab95f6c` |
| `tests/intake-replay.test.mjs` | `983db4c7327301077c7ce15e12874799716e47f7f4b27c9fbac9229b2d205e3c` |
