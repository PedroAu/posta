# Revisão independente — one-click no app local

**Data:** 2026-11-05  
**Resultado:** PASS parcial dos casos examinados; não é gate operacional ou da Story 0.2.

`node --test tests/one-click-app.test.mjs tests/maintenance-http-abort.test.mjs tests/intake-receiver.test.mjs`: **13/13, exit 0** no Node local, com SQLite e HTTP loopback de fixture. Os ensaios cobrem formulário URL-encoded e multipart, repetição idempotente, cancelamento de job pendente, campos duplicados, conteúdo inválido e excessivo, manutenção ativa e corpos incompletos desconectados.

Um ensaio HTTP independente adicional com banco em memória confirmou cinco cenários: token desconhecido retorna 404; corpo gzip não suportado retorna 415; campo duplicado e arquivo multipart retornam 400; um POST válido sem sessão válida e com Origin externo retorna 200, sem Set-Cookie, e altera o contato correspondente. Os quatro cenários de erro não criaram supressão. Não houve rede externa, provedor ou dados reais.

## Limites

- Os testes HTTP usaram composição de teste do mesmo core e o fluxo legado; não exercitaram a composição interna V2 de operação nem demonstram exclusão contra processos externos.
- A manutenção atual responde 503 sem persistir o pedido; a correção não é receptor durável nem comprova retry do cliente. Não demonstra que um pedido não recebido foi recuperado.
- A persistência das três alterações em `store.suppress` usa chamadas distintas; a suíte não demonstrou atomicidade em falha física entre elas. O registro de supressão é realizado primeiro, mas isso não é prova de durabilidade física ou de comportamento de worker legado fora dos cenários testados.
- O limite de tempo e a cobertura efetivos do proxy/host, a política de logs do caminho com token, o Node/Linux implantado e o estado de produção não foram verificados.

## SHA-256 revisados

| Arquivo | SHA-256 |
| --- | --- |
| `server/app-core.mjs` | `e08af7b7eb6187b6a339af1ead5f68e5f07f3f5bf2ee688d1479173bd1b6a04e` |
| `server/intake/protocol.mjs` | `05d46746973cc435523efc8a605f3ce454226e753210e8c25c50941802d8df33` |
| `tests/one-click-app.test.mjs` | `1c7cfe236283977b078834f44c55ca1409531a13f72c390d0045ad9d9273fe52` |
| `tests/maintenance-http-abort.test.mjs` | `5b08e3880deb13ef5b4cd453c9b21edd641d1eaf90896d1edde6d3c9e31a5038` |
