# QA independente — lista de instruções do executor assíncrono

**Data:** 2026-11-05  
**Resultado:** PASS parcial da recusa de SQL de controle; CONCERNS sobre vínculo da fase à operação. Sem gate operacional.  
**Escopo:** Node 22.23.3, SQLite sintético e autoridade/guarda fakes. Sem rede AWS, dados operacionais, publicação ou envio.

## Resultado da correção anterior

A view transacional agora aceita apenas strings SQL exatas cadastradas e expõe somente o método previsto para cada statement. Após inserir um conflito sintético pela instrução permitida, ensaios independentes de `COMMIT`, `END`, `ROLLBACK`, `SAVEPOINT`, `PRAGMA`, comentário seguido de `COMMIT`, alteração direta do journal e subconsulta não autorizada foram recusados; a transação foi revertida, com **0 conflitos e 0 linhas no journal**. O executor ficou incerto. A verificação corrige os cenários de SQL de controle descritos no [parecer anterior](story-0.5-async-commit-executor-independent-recheck-20261105.md).

O teste existente de statement retido também passou. O callback não recebe a conexão bruta pela view, mas código que já detenha a conexão continua fora dessa fronteira. A lista de instruções não é prova de isolamento do host ou de posse do fence durante o commit.

## Ressalva — instrução permitida não é vinculada à fase

`run({ phase }, action)` ainda fornece ao callback todas as instruções da lista, independentemente da fase. Em fixture, uma ação submetida como `phase: 'binding'` executou a instrução permitida de **inserção de conflito**; a execução retornou `confirmed: true`, com `clean: false`, e deixou **1 conflito e 1 linha no journal**. O journal classificou a operação como `binding`, embora a mutação fosse de conflito. Portanto, a evidência registrada da fase não prova, por si só, que apenas a operação daquela fase ocorreu.

Esta é uma chamada ao executor interno com callback fornecido pelo teste. A fachada privada expõe operações fixas ao consumidor e não demonstramos que uma requisição HTTP possa escolher fase, SQL ou argumentos; tampouco comprovamos impacto operacional. O risco é de uma composição interna incorreta ou futura reutilização do executor. O executor ainda não implementa uma view adequada aos commits de replay: não se pode inferir que as capacidades de replay já estejam cobertas por essa lista de persistência.

**Recomendação:** associar cada fase a operações internas fixas ou, no mínimo, a um conjunto de instruções e métodos estritamente correspondente ao comportamento esperado, sem aceitar SQL ou fase de chamadores externos. Validar também o escopo dos argumentos de tenant/identidade e separar operações de persistência e replay. Testar que uma fase não consiga executar mutações de outra e que a falha não deixe efeito ou journal confirmado. Não interpretar a lista atual como prova de fencing, atomicidade entre serviços ou autorização de ACK.

## Testes e hashes

`npx --offline --yes node@22.23.3 --test tests/intake-async-commit-executor.test.mjs tests/intake-spool-async.test.mjs tests/intake-spool-checkpoint.test.mjs`: **24/24, exit 0**, sem skips. Os ensaios adicionais acima usaram fixtures independentes em memória.

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/async-commit-executor.mjs` | `000cb47532e9e5474b8fbfd8ce979313f5ad3c9b5cc05712a958ac5c3c954a3b` |
| `server/intake/private-async-spool.mjs` | `e2b318129a494aef56944dc9e298136460825a0d34477aeb84efd96ecbaa97ee` |
| `server/intake/spool-store.mjs` | `07e0ed57c8676d417f09730a5bf66a49b3f8e35a8129ed17e5323cb12f9ed4a9` |
| `tests/intake-async-commit-executor.test.mjs` | `97f52646f4c33667cf9cee61cf214b97151ced5bd21d0a311ee625296446ff39` |

Nenhum arquivo de runtime ou dado operacional foi alterado nesta revisão.
