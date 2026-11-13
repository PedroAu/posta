# Revisão independente — replay e ingresso de eventos SNS

- **Data:** 2026-11-05
- **Resultado:** FAIL parcial da fronteira de verificação; não é gate de produção.
- **Escopo:** módulos locais, SQLite em memória, lock e verifier sintéticos; nenhuma conexão externa ou dado operacional.

## Achado HIGH — retorno negativo do verificador é aceito

Tanto `createSnsReplay` como `createIntakeCoordinatorCore` fazem `await verifySns(envelope)` e consideram ausência de exceção suficiente. Um verificador confiável que represente assinatura inválida por retorno explícito `false` é, portanto, interpretado como aprovação.

**Reprodução:** usando o mesmo setup da fixture de replay e `verifySns: async () => false`, um evento SNS sintético `Complaint` retornou `{status:"applied"}` e gravou uma supressão. Na fixture do coordenador, o mesmo retorno resultou em `{status:"persisted",httpAcknowledgementPermitted:false}` e uma intenção gravada. O verificador atual `createSnsVerifier` retorna `undefined` em sucesso e lança em falha, e as composições analisadas não estão ligadas à operação; esta reprodução não demonstra falsificação de SNS, ACK HTTP ou impacto em produção.

**Correção recomendada:** definir e aplicar contrato inequívoco entre os componentes. Preservando o verificador existente, aceitar somente o retorno de sucesso explicitamente documentado (`undefined`, e `true` se deliberadamente suportado), rejeitar `false` e qualquer resultado inesperado antes da persistência ou efeito. No replay, seguir a política conservadora de quarentena/erro; no ingresso, sem intenção nem sucesso. Cobrir `false` síncrono/assíncrono, retorno inesperado, exceções, assinatura real v1/v2 e efeitos zero. Revalidar todos os callsites, pois o fence/verificador injetado continua sendo fronteira de confiança e não prova autoridade real.

## Outras verificações

- `node --test tests/intake-sns-replay.test.mjs tests/intake-coordinator-core.test.mjs tests/intake-replay.test.mjs tests/intake-spool-store.test.mjs`: **62/62**, exit 0, sem skips.
- Em fixture independente, a aplicação direta seguida do replay e a ordem inversa mantiveram uma identidade SNS e uma supressão. Isso cobre apenas a mensagem e o tenant sintéticos exercitados, não concorrência real ou exaustividade.
- Os testes existentes exercitam RSA v1/v2 local, ambiguidade de tenant, destinatário oculto, quarentena, adulteração de identidade/digest, rollback principal e repetição após falha no segundo commit.
- Não foram comprovados fence real, exclusão de escritores não cooperantes, disponibilidade/certificado histórico, recuperação após restore, isolamento de filesystem ou confiabilidade de ACK.

## SHA-256 dos arquivos examinados

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/sns-replay.mjs` | `bb844ae80276f7d7bac1d6fb6edc535e700a9b1aa957caaa759b858894eba090` |
| `server/intake/coordinator-core.mjs` | `7f229e99127be4cc675413d69e07b33aedf1aa5be326282545c623ed00920d1b` |
| `server/intake/spool-store.mjs` | `be761b7c90f5ae5bb04b678492a1ce1a1d842d9add363d6a1c1bb8a1b04bd7aa` |
| `tests/intake-sns-replay.test.mjs` | `a3c6e361e809f6e7dbf4b7a99a1f7ddb9af647f22ac44fce2a7741959cb17279` |
| `tests/intake-coordinator-core.test.mjs` | `7dd7502cb2dc02ee2c85682f7f5b231b3ceea79eb26ba432471c358cdfa4ea83` |
