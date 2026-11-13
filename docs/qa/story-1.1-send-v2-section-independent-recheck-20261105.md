# Story 1.1 — Rechecagem independente da seção de envio V2

**Data:** 2026-11-05  
**Resultado:** PASS parcial dos caminhos do [parecer anterior](story-1.1-send-v2-section-independent-20261105.md). Não é aprovação de integração ou operação.

O claim agora reserva uma tentativa para uma seção opaca ativa, e início, leitura do job e conclusão exigem a mesma seção. A API anterior de reatribuição não é mais exposta. Em fixture independente com SQLite temporário, migrations e módulo V2 real, claim sem seção ou com seção falsificada foi recusado sem criar tentativa; início e leitura com seção diferente foram recusados. Após iniciar sob a geração `g1`, fechar a seção e abrir outra em `g2`, não foi possível ler ou concluir a tentativa com a seção nova; ela permaneceu `prepared`. A primeira execução da reprodução teve uma asserção de mensagem excessivamente restrita e exit 1; a rejeição havia ocorrido. A execução corrigida passou sem depender do texto da mensagem.

`node --test tests/maintenance-v2.test.mjs`: **37/37**, exit 0. Inclui testes das duas gerações, testes HTTP em loopback e casos de Promise imediatamente resolvida/rejeitada. Nenhum provedor, rede externa ou dado operacional foi usado.

## Limites

- O verifier de fence é uma dependência da fábrica e precisa ser confiável; um fake não comprova autoridade no host. Não há prova de exclusão durante commit ou início efetivo de chamada externa.
- Uma falha após commit de claim pode deixar tentativa `prepared` sem capability retornada ao chamador; isso bloqueia o fluxo e exige reconciliação, não significa rollback.
- O módulo e a orquestração ainda não estão integrados ao worker/HTTP operacional. A prova de que não existem caminhos diretos ou chamadores privilegiados capazes de contorná-los depende da composição e isolamento de runtime.
- A fotografia de testes não estabelece durabilidade física, encerramento real de processos antigos, privacidade operacional ou prontidão de envio.

## SHA-256

| Arquivo | SHA-256 |
| --- | --- |
| `server/send-v2-flow.mjs` | `e75a48f547066d4b7605f9634e118ae8837fd99f2e7178d5ae65ef453d162d1e` |
| `server/maintenance-v2.mjs` | `4ddbf86f5fde87931b81bfc73d9ae6efa7deaf48e0a7d7be5375cffe8fb41a64` |
| `tests/maintenance-v2.test.mjs` | `c06bef07050e627f037b0fddc217495a28addb6169e8ce7f4c0172184c69af13` |
