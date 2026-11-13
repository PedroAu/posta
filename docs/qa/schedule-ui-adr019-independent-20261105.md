# Revisão independente — UI e ADR-019

Data: 2026-11-05. Parecer: **ressalva** por informação contraditória após concorrência. Fixture local com backend real em memória, envios desabilitados e zero jobs; não demonstra implantação ou entrega.

## Achado reproduzido: aviso de criação contradiz estado atual

`resolveOperation` confirma o ID da intenção na lista, mas não confere seu estado antes de informar que ela permanece aguardando liberação. Em teste isolado, a UI criou a intenção; antes da resposta alcançar a UI, outra operação real cancelou a mesma intenção. Após a leitura, a tela mostrou simultaneamente “Intenção registrada. Ela permanece aguardando liberação de segurança.” e “Cancelada”. A auditoria confirmou um cancelamento e zero jobs. A operação de criação ocorreu; o erro é a afirmação de que continua aguardando. Sugerimos apresentar o resultado da operação e o estado atual sem afirmar estado obsoleto, incluindo cobertura de alteração concorrente.

## Verificações

- Suíte `tests/schedule-ui.e2e.mjs` passou em Node 25 e em Node 22.23.3. Abrange POST retido antes da chegada, fechamento com tombstone, POST tardio sem efeito adicional, commit com resposta perdida, consulta/reconciliação, reabertura e reconciliação por outra aba; audita duplicatas e zero jobs.
- O teste adicional de concorrência usou duas operações autenticadas sobre o backend real na mesma fixture. O segundo POST foi executado após a resposta do primeiro no servidor e antes de entregá-la à interface. Teste temporário removido.
- O marcador local permanece até resultado terminal e consulta; registros antigos/inválidos são preservados e geram pedido de suporte por inspeção do código. Timeout ou erro de reconciliação preserva o bloqueio; 404 isolado não libera, usa fechamento durável.

## Limites

O armazenamento é por origem, navegador/perfil, tenant e campanha; outros dispositivos não compartilham o marcador. A suíte usa marcador sintético para outro tenant e não testa concorrência entre dispositivos nem troca real de conta. `localStorage` não fornece transação de comparação e escrita entre abas, portanto não prova exclusão mútua. O backend deve manter idempotência, restrições de domínio e isolamento mesmo com operações distintas concorrentes. Limpeza de dados do navegador perde a chave local. Marcadores legados não são reconciliados automaticamente. Erros e respostas malformadas durante fechamento permanecem bloqueados por inspeção, sem cobertura independente exaustiva neste parecer.

## SHA-256

```text
d16074f40e4740cc42d27707a283a5dfbe091715a45c268c8e7b7ce60d3de031  src/ScheduleIntentPanel.tsx
1cff712cf4ed3a786ad943dfd13995023c59642c8e6bfce83fb17e96c31db0d5  src/Composer.tsx
6d83d797a8c626e7f5e4ebfb6feee6282a8619a8da54269a94823720d55bdde3  tests/schedule-ui.e2e.mjs
2616e85b3d92ffdd0addf30a4deb136ee44c677d464bb2256a2f86e443232214  server/campaign-schedule-intents.mjs
94de070df110919305109553be8171d3efb0277729ad6634f0c7f34f1be51db0  docs/architecture/decisions/ADR-019-operacoes-agendamento.md
```
