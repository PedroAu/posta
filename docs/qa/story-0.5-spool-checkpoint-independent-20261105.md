# QA independente — compromisso do spool

**Data:** 2026-11-05  
**Resultado:** FAIL parcial — bytes TEXT distintos podem produzir o mesmo compromisso.  
**Escopo:** SQLite `:memory:`, dados e chaves sintéticos; não houve acesso à AWS, dados reais ou alteração de runtime.

## Achado HIGH — conversão de TEXT perde bytes antes do HMAC

`computeSpoolCommitment` obtém colunas TEXT como strings JavaScript e as codifica novamente em UTF-8. O driver `node:sqlite` converte sequências UTF-8 inválidas distintas para o mesmo caractere de substituição e trunca o TEXT no primeiro byte NUL. O frame do HMAC, portanto, não representa necessariamente os bytes existentes no SQLite, contrariando a promessa do módulo de autenticar as células exatas.

Reprodução independente: criar schema gerenciado e intenção sintética; alterar `policy` usando SQLite e calcular o compromisso dentro de `BEGIN`/`ROLLBACK`, com o mesmo contexto e chave. Tanto no Node padrão quanto no Node 22.23.3:

| Valores TEXT no SQLite (`hex(policy)`) | Valores retornados pelo driver | Resultado |
| --- | --- | --- |
| `80` e `81` | `�` e `�` | HMAC igual: `3e422fa41912cb279b140610b3afefc719f3312b4798ddc555f68b937d865ac9` |
| `610062` e `610063` | `a` e `a` | HMAC igual: `c3e9801edf6dc878d736f6ae628f59ba62dfff442216b46815e396c6a8cc6b55` |

As alterações usam SQL direto em fixture e não demonstram que esses valores possam ser introduzidos pelo fluxo HTTP nem por um escritor confiável. A colisão mostra que o compromisso não distingue alterações em bytes persistidos sob corrupção, restauração ou escrita direta. `PRAGMA integrity_check` não as recusou nos cenários testados. O sinal `clean` permanece `false`; esta revisão não constatou ACK operacional.

**Correção recomendada:** para cada célula, recuperar bytes TEXT por `CAST(coluna AS BLOB)` e registrar separadamente `typeof(coluna)` ou rejeitar explicitamente qualquer TEXT cuja representação não possa ser comprovada byte a byte. Preservar distinção TEXT/BLOB/INTEGER/NULL, ordenação determinística e enquadramento sem ambiguidade. Alterar e versionar o formato do compromisso; nunca interpretar silenciosamente um compromisso anterior como o novo. Cobrir UTF-8 inválido, NUL em início/meio/fim, caracteres multibyte e todas as colunas TEXT, reabertura e verificação independente de bytes.

## Outros controles e limites examinados

- TEXT `a` (`61`) e BLOB `61` produziram compromissos diferentes, devido às tags distintas.
- TEXT `00` e `0000` também produziram HMAC igual; ambos são lidos como string vazia. Um número real inserido em coluna com afinidade TEXT foi lido como texto; essa observação não comprova cobertura exaustiva de todos os valores numéricos. Uma leitura de inteiro fora do intervalo seguro de JavaScript lançou `RangeError`, sem truncamento silencioso no ensaio.
- `node --test tests/intake-spool-checkpoint.test.mjs`: **3/3**, exit 0. A suíte anterior não cobria bytes inválidos ou NUL em TEXT.
- A separação da chave de integridade é pré-condição da composição confiável; o módulo não tem acesso às demais chaves para comprová-la. A exigência de uma transação existente e de callback de fence não comprova exclusão contínua, completude da fonte ou autoridade independente.

## Proveniência

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/spool-checkpoint.mjs` | `b7f6a324a2b8a073b31baf53d0853d834848300c0ddaadcd0abf9083a8bc3d93` |
| `server/intake/spool-schema.mjs` | `5221fee55973c3735affa102281f94f293cf39fff9258a97b6662af0b894b6e4` |
| `tests/intake-spool-checkpoint.test.mjs` | `57a764c30df00928aafbfb2232341dee0b5d5ea78f863df05257e283763d2eaf` |
