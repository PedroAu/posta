# Revisão independente — painel de intenções de agendamento

**Data:** 2026-11-05  
**Resultado:** CONCERNS para atualização de estado visual; sem evidência de envio indevido.

## Escopo e resultados

`node tests/schedule-ui.e2e.mjs` passou em navegador Chromium local, Express e SQLite `:memory:` isolado. O ensaio cobriu offset inválido, criação, repetição idempotente, cancelamento, invalidação de aprovação, histórico inconsistente, Axe em 390 px e ausência de jobs. Nenhum provedor foi chamado.

Em reprodução independente, uma intenção com a indicação **Aprovação vigente** foi registrada e a campanha foi alterada diretamente pelo endpoint autenticado, invalidando a aprovação no backend. Antes de clicar em **Atualizar intenções**, o painel continuou exibindo **Aprovação vigente**. Ao clicar em atualizar, passou a mostrar **Aprovação invalidada**. O teste terminou com zero jobs. A reprodução usou uma cópia temporária do E2E, removida após a execução.

## Achado — listagem pode mostrar aprovação desatualizada

A listagem é consultada ao montar o painel, após uma ação ou quando o usuário pede atualização; não há reconsulta periódica, ao retomar foco, ou quando o objeto `approval` é atualizado. Uma alteração por outra sessão pode, portanto, deixar uma intenção com rótulo de aprovação vigente por tempo indeterminado enquanto o painel permanece aberto. O estado persistente continua `pending_safety_gate` e o ensaio não demonstrou criação de job, envio nem aceitação de aprovação inválida pelo backend. O risco demonstrado é de informação operacional incorreta ao proprietário.

**Recomendação:** reconsultar a listagem no retorno de foco/visibilidade e em intervalo limitado ou sempre que a inspeção autoritativa da aprovação mudar, com cancelamento e controle de respostas antigas. Durante indisponibilidade, não apresentar a última condição como atual sem indicação de que está desatualizada. Testar troca de campanha durante uma consulta e assegurar que atualização não emite ou cancela intenções.

## Limites

O ensaio não testa o executor real de agendamento, fencing, servidor AWS, entrega externa ou carga. Não foram exercitadas exaustivamente todas as corridas de rede e mudanças de sessão; este parecer não conclui a Story 1.5 nem autoriza envio.

## SHA-256

| Arquivo | SHA-256 |
| --- | --- |
| `src/ScheduleIntentPanel.tsx` | `1a493397f0da9739b35df1e7c3e240ab648925e0d80ac625b0cc3f38a03a2a3a` |
| `src/Composer.tsx` | `78ef9debef2dbfca5539db09d8bd43d27d905449c7631c5e57e09ff3a53ee2b3` |
| `tests/schedule-ui.e2e.mjs` | `30fd49c9936b399e020c3fac9943bc336d8687c1b776ebbe03627be317ac427b` |
