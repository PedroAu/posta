# Reavaliação independente — agendamento e timeout

Data: 2026-11-05. Parecer: **ressalva** para operação com rede instável; a correção de consulta anterior foi verificada, mas escrita pendente ainda não possui recuperação limitada.

## Achado: escrita pode permanecer pendente indefinidamente

Em `ScheduleIntentPanel.tsx`, `readIntents` limita a consulta a oito segundos, mas `perform` aguarda `action()` sem limite. Enquanto o POST de criação ou cancelamento permanece pendente, `inFlight.current` bloqueia as atualizações por foco, visibilidade e intervalo. O painel pode ficar bloqueado indefinidamente. Achado por inspeção do código; não foi executada simulação específica de POST travado.

Uma resposta de escrita que não chega deixa o resultado **incerto**: o servidor pode ter persistido a operação. Não repetir a escrita automaticamente; ao recuperar a comunicação, consultar e reconciliar o estado persistido e a auditoria antes de oferecer nova ação. Validar também a resposta tardia e a troca de campanha durante a reconciliação.

## Verificação executada

- `node tests/schedule-ui.e2e.mjs`, Node 25: passou, incluindo GET sem resposta, erro após timeout, ações desabilitadas, recuperação por foco, sessão externa invalidando aprovação, erro HTTP, acessibilidade Axe e zero jobs.
- `npx --offline --yes node@22.23.3 tests/schedule-ui.e2e.mjs`: passou, com os mesmos cenários e zero jobs.
- Teste temporário independente em fixture isolada, Node 25: manteve GETs pendentes, confirmou cancelamento desabilitado inclusive por clique programático e contagem de auditoria inalterada; liberou uma consulta posterior e depois uma resposta antiga forjada, confirmando que a resposta antiga foi descartada. Zero jobs. O teste temporário não foi mantido.

Os resultados se referem à fixture local, sem envio, e não comprovam operação no servidor de produção. O teste de escrita travada permanece pendente para a correção seguinte.

## SHA-256 dos arquivos avaliados

```text
14ed4d5641731bc5dcc5789e85b449fb525ad05577a3adc9cffbb8d4876571b1  src/ScheduleIntentPanel.tsx
78ef9debef2dbfca5539db09d8bd43d27d905449c7631c5e57e09ff3a53ee2b3  src/Composer.tsx
0394632731b8709f5fb77014e707fe7890b40585f711163a8e5ccddc48d5e673  tests/schedule-ui.e2e.mjs
```
