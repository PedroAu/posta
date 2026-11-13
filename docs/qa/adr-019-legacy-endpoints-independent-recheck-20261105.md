# ADR-019 — rechecagem independente dos endpoints legados

Data: 2026-11-05. Resultado: **PASS para o fechamento local das rotas legadas no processo atualizado**, com a ressalva operacional abaixo. Complementa a revisão anterior, cujos hashes e conclusão descrevem a versão anterior dos arquivos.

As rotas POST legadas de criação e cancelamento retornam 410 após autorização e verificação de propriedade. O GET de intenções permanece disponível. A rota de simulação permanece separada; os testes existentes de simulação passaram. A simulação pode criar jobs locais de simulação: a afirmação de zero jobs abaixo diz respeito às chamadas de agendamento examinadas, não à simulação.

O teste HTTP existente fecha uma chave de criação e verifica que seu POST tardio permanece `closed`; depois verifica 410 para o POST legado e nenhuma intenção. Em outra operação, cria uma intenção, fecha a chave de cancelamento, verifica 410 no cancelamento legado, mantém a intenção pendente e não produz auditoria de cancelamento nem jobs. O fechamento diz respeito à chave individual; a resposta 410 das rotas legadas vem do bloqueio de rota, não de um tombstone global.

Um teste independente temporário de HTTP local verificou ambos os POSTs legados: sem sessão 401, outro tenant 404, proprietário 410; GET do proprietário 200; zero intenções e jobs criados. Repetições atingiram o limite comum de `/api` e receberam 429. Resultado do teste adicional: 1/1. A suíte `npx --offline --yes node@22.23.3 --test tests/campaign-schedule-intents.test.mjs tests/platform.test.mjs tests/migrations.test.mjs` passou com 74/74. Somente fixtures locais foram utilizadas.

Um processo antigo ainda ativo conserva o código antigo e pode aceitar suas próprias rotas legadas. Esta revisão não prova que ele tenha parado nem que requisições já admitidas estejam drenadas; contenção, fencing e verificação do processo são pré-requisitos separados para a transição operacional. A API de baixo nível legada permanece no módulo para outros usos e não ganha uma garantia de tombstone pelo fechamento HTTP. Não houve execução na AWS, envio real ou alteração de runtime nesta revisão.

SHA-256 dos arquivos examinados:

```text
072d550a606a45285959fd6cf0e9bf57641a97da39de0271a11047b4be0555ec  server/app-core.mjs
f2db0210692616e3308523edd6def6dcd31194ad4dde3d70386915792482b529  tests/platform.test.mjs
d16074f40e4740cc42d27707a283a5dfbe091715a45c268c8e7b7ce60d3de031  src/ScheduleIntentPanel.tsx
```
