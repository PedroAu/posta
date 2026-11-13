# Story 1.1 — Ensaio sintético da saída transacional

**Data:** 2026-11-04  
**Resultado:** verificação parcial local; não é gate de story nem autorização operacional.

O protótipo exclusivo de testes recebeu hooks sintéticos para as fronteiras após auditoria, atualização de estado e commit. Em bancos temporários próprios, subprocessos e conexões distintas disputaram `BEGIN IMMEDIATE`: o segundo processo observou `SQLITE_BUSY` antes de o primeiro ser liberado. Após a saída, outra saída foi recusada com uma única auditoria; ativação e admissão subsequentes observaram o estado serializado. Uma nova geração com lease ativo recusou saída até a liberação explícita do lease.

Um subprocesso encerrou com `process.exit(81)` após inserir auditoria, após alterar estado e após commit. A reabertura da fixture mostrou, respectivamente, manutenção ativa sem auditoria de saída, manutenção ativa sem auditoria de saída, e manutenção inativa com uma auditoria. Retentativa das duas primeiras foi aceita uma única vez; após commit foi recusada. Esses ensaios não representam queda de energia, erro físico de disco ou `SIGKILL`, nem cobrem todas as corridas possíveis.

- `node --test tests/maintenance-resume-prototype.test.mjs`: 5/5, exit 0.
- `npx biome lint tests/maintenance-resume-prototype.test.mjs tests/helpers/maintenance-resume-prototype.mjs`: exit 0.
- SHA-256 `tests/maintenance-resume-prototype.test.mjs`: `a820f3f71d65b93fdf3aecd52bd1ae8ba9e304c3c09794ec65bb9ee6f3bfc9e8`.
- SHA-256 `tests/helpers/maintenance-resume-prototype.mjs`: `55905dc7f997073611b92699ef741d076481647de7744991776f9a95456fd060`.

O atestador é callback fake: a prova de transação SQLite não demonstra isolamento contra escritores não cooperantes, proteção do caminho/inode, integridade de schema, recebimento de descadastros/eventos, autorização operacional ou contenção de credenciais, conexões e processos antigos. O helper não foi ligado ao runtime ou CLI, e não constitui implementação de saída de manutenção. Não houve rede, uso de banco operacional ou envio.

## Rework do harness após QA independente

A espera pelos marcos e término dos filhos agora possui limite. Todos os filhos são rastreados e, no cleanup, os ainda ativos são encerrados e todos são aguardados antes da remoção da fixture; falha no prazo de cleanup impede a remoção. O teste adicional exercita filho que termina sem produzir o marco, filho silencioso até timeout e interrupção após `LOCKED` e `BUSY`, verificando término dos filhos e remoção dos diretórios. O parecer anterior permanece histórico, pois seus hashes se referem aos bytes anteriores.

- `node --test tests/maintenance-resume-prototype.test.mjs`: 6/6, exit 0.
- `npx biome lint tests/maintenance-resume-prototype.test.mjs tests/helpers/maintenance-resume-prototype.mjs`: exit 0.
- SHA-256 atual `tests/maintenance-resume-prototype.test.mjs`: `b7461235e07132d436b1e73d3fb79fdaea2f51a0976c770d21d7659ae8881b2b`.
- SHA-256 atual do helper mantém `55905dc7f997073611b92699ef741d076481647de7744991776f9a95456fd060`.

Revisão independente dos bytes novos permanece pendente; os limites da seção anterior continuam aplicáveis.
