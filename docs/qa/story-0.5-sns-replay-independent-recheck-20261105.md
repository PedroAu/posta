# Rechecagem independente — verificação SNS no ingresso e replay

- **Data:** 2026-11-05
- **Resultado:** PASS parcial do achado de retorno negativo em [parecer anterior](story-0.5-sns-replay-independent-20261105.md); não é gate da story ou autorização operacional.
- **Escopo:** módulos locais, SQLite em memória, locks e verificadores sintéticos; sem rede externa ou dados operacionais.

## Evidências

Os dois componentes agora aceitam exclusivamente `undefined` como retorno de sucesso do verificador. Esse é o contrato atual de `createSnsVerifier`: retorna `undefined` após verificar e lança exceção diante de falha. Resultados diferentes não são interpretados como assinatura válida.

Em duas matrizes independentes de 18 cenários cada, funções síncronas e assíncronas retornaram `false`, `true`, `null`, `0`, string, objeto, array e símbolo; o coordenador recusou todas sem criar intenção, enquanto o replay colocou a intenção em quarentena sem gravar supressão ou marcador principal. O retorno `undefined`, síncrono ou assíncrono, seguiu o caminho positivo esperado. Exceção síncrona e rejeição assíncrona foram verificadas adicionalmente nos dois componentes: ingresso recusado sem persistência e replay em quarentena sem supressão.

`node --test tests/intake-sns-replay.test.mjs tests/intake-coordinator-core.test.mjs tests/intake-replay.test.mjs tests/intake-spool-store.test.mjs`: **64/64**, exit 0, sem skips. Os testes incluem assinaturas RSA v1 e v2 com certificado e chave sintéticos, sem rede.

## Limites

O contrato `undefined` é uma convenção do verificador atual; um verificador que retorne `true` é rejeitado mesmo quando pretenda sinalizar validade. A revisão não comprova que uma função escolhida pela composição realmente verifique a assinatura, nem autoridade, material de certificado histórico, durabilidade física, exclusão de processos, fencing ou completude do spool. O replay em quarentena e o receptor sem ACK operacional continuam sujeitos aos gates próprios da 0.2/0.5.

## SHA-256 dos bytes examinados

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/sns-replay.mjs` | `813a4bb00b36d90c8229e3dda2b6a8b34a7f9b4437c086c821373fed7e22ad38` |
| `server/intake/coordinator-core.mjs` | `b24fc18b774027d6e6f64fb2ca5c6cf65b8c927ea59e32c3ee2920196a23834a` |
| `server/intake/spool-store.mjs` | `be761b7c90f5ae5bb04b678492a1ce1a1d842d9add363d6a1c1bb8a1b04bd7aa` |
| `tests/intake-sns-replay.test.mjs` | `f97ecc5548098f0712b292659df077c4257e56e099b30e574d2cb255338e4c2e` |
| `tests/intake-coordinator-core.test.mjs` | `e7afec3dec1bb4db45f93668a9ca61a7f65352c3f043dee2f6889fc5f092299c` |
