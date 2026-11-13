# Rechecagem independente — painel de intenções

**Data:** 2026-11-05  
**Resultado:** PASS parcial para o achado original; CONCERNS para consulta pendente e ação sobre estado não confirmado.

## Achado original

O E2E com backend Express e SQLite em memória, Chromium local, gates de envio desativados e outra sessão autenticada alterando a campanha passou em **Node 25.8.1 e Node 22.23.3**. A listagem passou a exibir a aprovação invalidada pela atualização periódica, sem clicar no botão manual. Foram também exercitados retorno de foco, resposta HTTP 503, recuperação, histórico inconsistente e Axe em viewport de 390 px. O ensaio manteve **zero jobs** e não chamou provedor.

## Ressalva — consulta pendente não possui prazo e cancelamento permanece disponível

Em cópia temporária do E2E, substituí `fetch` no navegador por uma Promise que nunca resolve para a consulta GET de intenções e disparei foco. Após **nove segundos**, a tela ainda mostrava “Verificando estado das intenções e aprovações…” e o botão **Cancelar intenção** permanecia habilitado. Restaurei o `fetch`, disparei foco e o painel voltou a mostrar a aprovação invalidada; a fixture terminou com zero jobs. O teste temporário foi removido.

A implementação aborta a leitura anterior no próximo refresh, porém não estabelece timeout individual que apresente indisponibilidade; enquanto o usuário vê “Verificando”, o estado de cancelamento ainda é o da leitura anterior. O ensaio não clicou no botão durante a consulta e não demonstrou cancelamento indevido, aprovação ou envio. A atualização a cada 15 segundos limita a frequência de nova tentativa, não comprova que uma resposta chegará ou que o estado exibido já foi confirmado.

**Recomendação:** limitar a duração da consulta, mostrar indisponibilidade ao exceder o prazo, desabilitar ações que dependem da listagem enquanto esta é verificada ou está indisponível e evitar que respostas tardias restabeleçam estado antigo. Testar também mudança de campanha ou desmontagem durante a leitura e uma tentativa de cancelamento concorrente.

## Limites e hashes

O E2E não comprova agendamento real, manutenção, AWS ou entrega. Não foram esgotadas todas as interleavings ou condições de rede. O executor real da intenção continua fora deste ensaio.

| Arquivo | SHA-256 |
| --- | --- |
| `src/ScheduleIntentPanel.tsx` | `caf2811dc03b2fb47c8de290d39f4d09127000dd61ea6146d237c76643f8fb01` |
| `src/Composer.tsx` | `78ef9debef2dbfca5539db09d8bd43d27d905449c7631c5e57e09ff3a53ee2b3` |
| `tests/schedule-ui.e2e.mjs` | `5bc45346f83d111f84de7438f0fa56f029971c834c63f341f4cb84ed685eeea1` |
