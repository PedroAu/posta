# Story 0.5 — QA independente de retry em quarentena

- **Data:** 2026-11-05
- **Resultado:** FAIL parcial para tratamento de retry de identidade em quarentena; não é gate formal da story.
- **Escopo:** primitivas locais, bancos SQLite separados em memória, provider, atestador e locks sintéticos. Nenhum serviço, dado operacional ou rede foi acessado.

## Achado HIGH — repetição de intenção em quarentena retorna duplicata

`createUnsubscribeReplay().replay` põe uma intenção em `quarantine` quando a referência histórica autenticada não pode ser resolvida. Em seguida, `createSpoolStore().persist` procura a identidade anterior por `delivery`, mas seleciona somente `id`, `tenant` e `digest`. Se coincidirem e o envelope for autenticável, retorna `duplicate` sem verificar o estado `quarantine`. A tabela de conflitos permanece vazia, pois essa quarentena vem da resolução do replay, não de divergência de digest.

Reprodução independente com duas bases `:memory:` e referência para um job sintético ausente: a primeira gravação retornou `persisted`, o replay retornou `quarantine`, o retry idêntico retornou `duplicate`, e a linha permaneceu em `quarantine`. Os 58 testes dirigidos existentes passaram, sem cobrir essa sequência. O retry não reativa ou altera o estado, mas o resultado se apresenta como duplicata normal de uma identidade bloqueada, contrariando o contrato de quarentena bloqueante. Não existe receptor HTTP integrado; não se demonstrou ACK HTTP, exposição pública ou envio incorreto.

Recomenda-se verificar estado antes de retornar duplicata, sob o mesmo lock por identidade; impedir confirmação normal de intenções `quarantine` e preservar o bloqueio persistente de conflito. Testar ambos os sentidos da concorrência, reabertura do banco, repetição de intenção aplicada e falhas de leitura/escrita, sem tratar falhas injetadas como prova de durabilidade física ou fencing externo.

## Escopo adicional e hashes

`node --test tests/intake-recovery-barrier.test.mjs tests/intake-spool-store.test.mjs tests/intake-envelope.test.mjs tests/intake-replay.test.mjs`: 58/58 testes, exit 0, sem skips. A revisão não modifica os limites conhecidos: callbacks confiáveis podem iniciar trabalho assíncrono, e a barreira ainda não impõe fencing/autoridade independentes nem comprova integridade global dos registros.

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/spool-store.mjs` | `c0f59bf223cbfea72a5c0dad7f4f28307cd9aaf76da1bdcac3048b2151419d3b` |
| `server/intake/replay.mjs` | `09159849c7719f67fd9d7a548b48d2d936dbae0781c64e75c8d87572f33782e7` |
| `server/intake/recovery-barrier.mjs` | `ff11f46e12af1885fbc70671f7cb4497a6418e7956a993c68cc4ecc5f6b5384b` |
| `tests/intake-replay.test.mjs` | `97d3ba9457454746149f39e57c9882d5887cd361594e177aa64428e3ee1b9abb` |
