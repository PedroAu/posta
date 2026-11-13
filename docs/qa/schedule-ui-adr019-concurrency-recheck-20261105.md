# Reavaliação independente — concorrência da UI

Data: 2026-11-05. Parecer: **aprovado no escopo testado**. As verificações usam backend real com banco isolado em memória, sem rede externa ou envio. Zero jobs nos cenários.

- A suíte `tests/schedule-ui.e2e.mjs` passou em Node 25 e Node 22.23.3. Cobre criação concluída, resposta retida e cancelamento da mesma intenção por outra sessão autenticada: o aviso reconhece que a última consulta a encontrou cancelada e a lista mostra “Cancelada”.
- Teste independente temporário executou a ordem inversa: cancelamento confirmado, resposta retida e nova intenção criada por outra sessão antes da resposta. A UI exibiu o cancelamento e os estados “Cancelada” e “Aguardando liberação de segurança”, correspondentes a intenções distintas. Auditoria confirmou um cancelamento.
- Teste independente temporário devolveu à UI uma lista simulada divergente, com intenção pendente após cancelamento real confirmado. A UI manteve o marcador e bloqueou ações. Após restaurar a leitura real, a reconciliação confirmou o cancelamento e liberou o painel.

Os testes temporários foram removidos. A leitura divergente foi simulada na resposta GET; ela não prova comportamento sob todos os tipos de corrupção ou concorrência. A UI representa o estado da última consulta, sujeito a alterações posteriores; limites de armazenamento e dispositivos do parecer anterior permanecem aplicáveis.

## SHA-256

```text
5a76a1a9d2f9ba308da892ab5248c2f9d09b1b5e9f4810d84b58006295aae8d9  src/ScheduleIntentPanel.tsx
1cff712cf4ed3a786ad943dfd13995023c59642c8e6bfce83fb17e96c31db0d5  src/Composer.tsx
4ce9342b1eb246f6ae87b3cc7acfc678401582898873981a2ebb99f5c50bfae3  tests/schedule-ui.e2e.mjs
2616e85b3d92ffdd0addf30a4deb136ee44c677d464bb2256a2f86e443232214  server/campaign-schedule-intents.mjs
```
