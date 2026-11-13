# Rechecagem independente — capacidades por fase do executor

**Data:** 2026-11-05  
**Resultado:** PASS parcial nos cenários de associação entre fase e instrução; não é gate operacional.  
**Escopo:** Node 22.23.3, SQLite temporário e autoridade/guarda fakes. Não houve AWS, rede externa, envio ou acesso à base operacional.

## Rechecagem

O cenário do [parecer anterior](story-0.5-async-commit-whitelist-independent-20261105.md), em que uma fase `binding` gravava conflito e era confirmada como `binding`, agora é recusado. Uma matriz independente de **12 verificações** também cobriu:

- `binding-check` tentando inserir guarda, `intent` tentando alterar nonce e `nonce` tentando inserir intenção: todos recusados, sem linha no journal local;
- `conflict`, `quarantine` e `binding-check` tentando usar consulta exclusiva de `intent`: recusados;
- leituras permitidas de `intent` e `nonce`: executadas e registradas; método não previsto foi recusado;
- `replay-main` e `replay-spool`: recusados antes de executar a operação; não se deve considerar que o executor já suporta replay;
- preservação de journal vazio nos cenários recusados, com o resultado incerto apropriado se a reserva externa sintética já havia ocorrido.

Os testes existentes também exercitam inserção legítima do spool, reserva de nonce, conflito/quarentena, instruções de controle SQL, statement retido e composição privada. Esta revisão não demonstrou bypass nos cruzamentos examinados.

## Limites

O executor continua aceitando callback interno e parâmetros para as instruções permitidas; a correção por fase não é sandbox contra código privilegiado que detenha conexão bruta, nem demonstra que uma chamada HTTP consiga escolher callback ou SQL. A composição privada precisa manter suas operações fixas e vincular corretamente instalação, tenant e argumentos. A verificação de fase também não comprova autoridade externa, exclusão contínua durante `COMMIT`, recuperação de chamadas ambíguas, cobertura das fontes, ACK ou `clean`. Nenhuma dessas capacidades fica liberada por este parecer.

## Testes e hashes

`npx --offline --yes node@22.23.3 --test tests/intake-async-commit-executor.test.mjs tests/intake-spool-async.test.mjs tests/intake-spool-checkpoint.test.mjs`: **25/25, exit 0**, sem skips. A matriz de 12 verificações acima foi executada separadamente em fixtures temporárias e passou 12/12.

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/async-commit-executor.mjs` | `603c5cf738a82fdaefdd21a46f33640e6e5e892f65b7e631b415f33ba3cb0cf9` |
| `server/intake/private-async-spool.mjs` | `e2b318129a494aef56944dc9e298136460825a0d34477aeb84efd96ecbaa97ee` |
| `server/intake/spool-store.mjs` | `07e0ed57c8676d417f09730a5bf66a49b3f8e35a8129ed17e5323cb12f9ed4a9` |
| `tests/intake-async-commit-executor.test.mjs` | `77915e12f66fe35ac7d16b772dd43392be0efd901e49a9104c8a41a4b284429b` |

Nenhum arquivo de runtime ou dado operacional foi alterado nesta revisão.
