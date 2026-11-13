# Story 0.5 — barreira de recuperação parcial

**Data:** 2026-11-04  
**Estado:** protótipo privado para revisão; não habilita ACK, cutover, receptor ou envio.

## Implementado

`server/intake/recovery-barrier.mjs` fornece abertura pessimista que grava `UNCERTAIN`, marca transacionalmente uma tentativa antes de executar trabalho e exige callbacks síncronos de lock global e verificador de fencing. O verificador é consultado antes da marca e novamente antes da operação. Há uma composição opcional de teste para chamar persist e replay sob essa sequência; `status` permanece `clean:false`.

Os testes cobrem ordem entre marca e trabalho, indisponibilidade/mudança da prova, lock ausente, falha de gravação, reabertura em processo distinto e chamada da persistência real com dependências sintéticas. Resultados locais: 6/6 testes dirigidos; lint, typecheck, 211/211 testes e build exit 0.

## Limites impeditivos

- Não existe autoridade independente de fencing, continuidade ou cobertura de fontes; callbacks falsos são apenas dependências de teste.
- A composição não substitui nem bloqueia chamadas diretas aos módulos de spool/replay; o protocolo ainda não cobre todos os entry points.
- Não há checkpoint preparado/confirmado, high-water, anti-replay externo, validação ao longo de toda a seção crítica, reconciliação integral ou decisão de cutover.
- A estrutura do ledger é criada pela primitiva, sem migration/contrato de schema formal e sem validação de identidade física dos arquivos.
- A abertura e o teste de lock ocorreram em fixture; não há prova de isolamento de processo não cooperante, filesystem ou falha física de energia.
- O protocolo não detecta requisições nunca recebidas nem prova que uma operação com resultado incerto não aconteceu. Não se deve interpretar os testes como prova operacional.

Story 0.5 permanece `InProgress`. Os próximos passos exigem autoridade/fencing verificáveis e integração que impossibilite bypass antes de qualquer `clean` operacional.

## Hashes revisados

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/recovery-barrier.mjs` | `97008b73c361552d0e8a934a3a71b55d690338479f71c9fcc1bda636420a8ba4` |
| `tests/intake-recovery-barrier.test.mjs` | `904860c9d5e12b94d7916f70d998da563494c20bd539338b7f8a72fac0e48133` |
