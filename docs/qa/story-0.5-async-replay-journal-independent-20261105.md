# QA independente — replay assíncrono e journal

- **Data:** 2026-11-05
- **Resultado:** FAIL parcial para o contrato de bancos distintos; não é avaliação de produção.
- **Escopo:** código local, Node 22.23.3, SQLite sintético em memória, sem acesso AWS, rede externa, transmissão ou dados operacionais.

## Achado — conexões distintas podem compartilhar o mesmo banco em memória

As factories internas `createUnsubscribeReplay` e `createSnsReplay` recusam o mesmo objeto de conexão e comparam dispositivo/inode quando ambos os caminhos são não vazios. Entretanto, não recusam dois caminhos vazios. `PRAGMA database_list` retorna `file: ''` tanto para um `:memory:` privado quanto para a URI `file:qa_shared_mem2?mode=memory&cache=shared`. Logo, duas conexões distintas com caminhos vazios não demonstram bancos fisicamente distintos.

Reprodução independente: abri duas conexões para a mesma URI compartilhada, criei uma tabela com um registro por A e confirmei que B enxergava o registro. Ambas as factories aceitaram A como spool e B como banco principal. Nenhum replay foi executado e nenhum efeito de negócio foi gravado. O problema afeta a pré-condição declarada de separar os dois bancos; não demonstra exploração por HTTP nem utilização operacional.

`createRecoveryCoordinator` já recusa identidades sem caminho e compara os dois arquivos antes de mutação. Essa proteção da composição não transforma as factories isoladas, incluindo suas novas funções `replayAsync`, em prova independente de isolamento; os testes de replay usam dois `:memory:` privados e não distinguem o caso compartilhado. As APIs são primitivas internas e dependem de composição confiável; não há receptor de produção conectado.

Recomendação: exigir uma capacidade de identidade emitida pela composição que detenha conexões e comprove arquivos distintos, ou recusar identidades em memória nas factories usadas pela composição gerenciada. Atualizar fixtures para arquivos temporários distintos, cobrir mesmo caminho, hardlink e memória compartilhada antes de transações e verificar zero efeitos. A comparação por caminho/inode ainda não elimina TOCTOU nem comprova fencing.

## Verificações e limites

`npx --offline --yes node@22.23.3 --test tests/intake-async-replay.test.mjs tests/intake-main-checkpoint.test.mjs tests/intake-async-commit-executor.test.mjs tests/intake-sns-replay.test.mjs tests/intake-replay.test.mjs`: **47/47, exit 0**. Os testes incluem sucesso/repetição, falhas de reserva/confirmação/observação, recuperação por marcador após falha entre commits, assinatura inválida e callbacks retidos. Esses resultados usam autoridades e locks sintéticos; não demonstram isolamento real, durabilidade física, recepção HTTP, política de certificados históricos ou ausência de corrida no host. Não foi realizado teste exaustivo de concorrência, rede ou crash físico.

## SHA-256 dos arquivos examinados

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/replay.mjs` | `f53c7b76849f1c01800d4b3f61d118cca9e1becc4e7c5fd95d1d81765aea8b87` |
| `server/intake/sns-replay.mjs` | `4860eda21d6d24448b83b4746f6c3fc26852451441a53f30ca2ea122d023f67f` |
| `server/intake/async-replay-control.mjs` | `6eb2b551bec0357cf908d5be78496d6fbe700876e869382091dc411e07c3268a` |
| `server/intake/async-commit-executor.mjs` | `47c17ac6cae4dace2bd4d132803398127e7ad80ee23d5d9b92444294fca98c14` |
| `server/intake/main-checkpoint.mjs` | `43c7e63cc1171f43766f7d0f9fb03a3840d7daecc066099635d327caf4415162` |
| `tests/intake-async-replay.test.mjs` | `85f4760308166f50683038d508b358e9d349e600cd83b7e008581a128b343cad` |
