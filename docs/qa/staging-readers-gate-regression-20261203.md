# Regressão do gate: leitores de staging — 03/12/2026

O caso197 da suíte geral falhou em `tests/campaign-schedule-staging-readers.test.mjs:77`. A asserção fornecia schema0010 com lista de pendências0011–0016 e esperava aceitação, enquanto o contrato explícito já exige0011–0018. Faltava0017 antes mesmo da inclusão de0018. O helper produtivo recusou corretamente uma lista incompleta; não houve evidência de falha dos leitores HTTP ou da migração de staging.

Alteração somente no teste: fornecer a lista exata atual até0018; comprovar que a lista truncada e uma migração futura0019 continuam recusadas. Nenhuma mudança em `supportedApplicationSchema`, bootstrap, scopes ou implementação produtiva. As asserções de preservação do job antigo, recusa de staged pré-existente e view efetiva permanecem.

Verificação:6/6 casos do arquivo PASS em Node22/Linux, incluindo HTTP/worker sintéticos com transporte local; Biome PASS. Logs `/tmp/posta-staging-readers-gate-fix.log` e `/tmp/posta-staging-readers-gate-fix-lint.log`. Nenhum processo ativo. A suíte geral convergida continua sob coordenação do parent; falhas de manutenção estão em investigação independente de QA.
