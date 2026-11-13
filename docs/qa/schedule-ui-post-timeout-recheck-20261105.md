# Reavaliação independente — timeout de escrita

Data: 2026-11-05. Parecer: **passa no escopo do navegador e da fixture**, com limites relevantes para uso em produção.

## Verificações

- `node tests/schedule-ui.e2e.mjs` (Node 25) e `npx --offline --yes node@22.23.3 tests/schedule-ui.e2e.mjs`: ambos passaram. Fixture com backend real em memória, envio desativado e zero jobs.
- A suíte manteve POST antes de chegar ao servidor, confirmou timeout e bloqueio, liberou resposta antiga simulada e reabriu a tela; o marcador continuou impedindo ações. Um marcador de outro tenant não bloqueou a campanha testada.
- No cenário em que o servidor confirmou cancelamento mas a resposta foi retida, um GET posterior exibiu o cancelamento sem liberar ações. Auditoria registrou um cancelamento.
- Teste temporário independente em Node 25 reteve efetivamente o POST de cancelamento até depois do timeout, então o liberou para o backend real. O cancelamento foi persistido tardiamente; após foco e consulta, o aviso e o bloqueio persistiram, sem criação de jobs. A simulação removeu o sinal de abort da chamada ao liberá-la para representar uma requisição que continua em execução no servidor. O teste temporário foi removido.

## Limites

O marcador usa `localStorage` por origem, tenant e campanha. Ele sobrevive à recarga no mesmo armazenamento, mas não coordena outros navegadores, perfis, dispositivos ou origens; limpeza de dados também o remove. O teste de tenant usa marcador sintético e não testa duas contas reais. A aplicação não oferece nesta correção um mecanismo durável de reconciliação e desbloqueio administrativo. Um GET sozinho não prova que uma requisição ainda em trânsito terminou; não repetir automaticamente a escrita em caso de resultado incerto. A suíte remove marcadores diretamente apenas para limpar a fixture, o que não é procedimento de recuperação de produção.

Os testes não comprovam comportamento em infraestrutura AWS, nem entrega de e-mails.

## SHA-256

```text
8eeb7450416d77bd8fb8d339dfaaba4c50f893fe8c8e39ca8157087c2d06d1dd  src/ScheduleIntentPanel.tsx
1cff712cf4ed3a786ad943dfd13995023c59642c8e6bfce83fb17e96c31db0d5  src/Composer.tsx
2b53028c0bcb5f637195682ea802a0aff5b672672257b734e38ea7de38e5306e  tests/schedule-ui.e2e.mjs
```
