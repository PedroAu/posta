# Rechecagem independente — store de conexão validada

- **Data:** 2026-11-05.
- **Resultado:** PASS parcial para a sombra TEMP e o banco anexado reproduzidos no [parecer anterior](story-1.1-validated-store-independent-20261105.md). Não é gate de bootstrap nem comprova isolamento operacional.
- **Escopo:** diretórios e bancos SQLite temporários, migrations locais, capacidades sintéticas; sem acesso a dados reais ou rede.

## Resultados

Em fixture com catálogo 0004, `ATTACH DATABASE ':memory:' AS extra` antes da construção foi recusado. Uma tabela `temp.entities` com a definição copiada de `main.entities` também foi recusada. Após construção sem objetos adicionais, preparei consulta do wrapper, criei `temp.entities` pelo handle bruto retido e executei a consulta preparada: ela falhou. Mesmo após remover a sombra, a conexão encapsulada permaneceu indisponível. O ensaio evidencia falha fechada quando a alteração externa permanece visível no momento da verificação; não prova que alterações transitórias entre as verificações sejam detectadas.

`node --test tests/validated-store-bootstrap.test.mjs tests/maintenance-v2.test.mjs tests/operation-runtime-v2.test.mjs`: **50/50, exit 0**, incluindo namespace existente ou criado durante carregamento assíncrono, view/trigger TEMP, `ATTACH`, statement preparado, permanência do bloqueio após remoção, transações de outro dono, restauração de `PRAGMA query_only` e operação de manutenção V2 com a conexão encapsulada. O teste de manutenção cobre os cenários exercitados, não todos os callsites.

O wrapper não oferece `ATTACH`, DDL ou métodos para instalar extensões via sua interface. Sua proibição lexical não é um authorizer SQLite. Quem mantém o handle bruto pode alterá-lo diretamente, mudar o schema principal ou criar e remover uma sombra fora da janela de verificação; o módulo declara essa fronteira. As verificações não vinculam identidade física do arquivo nem provam exclusão entre processos ou estabilidade entre uma checagem e o uso. A composição futura precisa possuir a conexão com exclusividade e demonstrar fencing antes de operação.

O diagnóstico de snapshot continua exigindo arquivo quiescente sem WAL/SHM, com `operationalReady:false`; seu `immutable=1` ignora WAL e as verificações de caminho não eliminam TOCTOU. Não se deve usá-lo para autorizar abertura do banco ativo ou saída de manutenção.

## Hashes SHA-256

| Arquivo | Hash |
| --- | --- |
| `server/db.mjs` | `3ac23417a10854ea8e427f1fef2a1905b862345e0dfff042e66e277946b0d480` |
| `server/validated-connection.mjs` | `47566608bc1c4303307d08b222ebcce099ea844add5d2ce56efb8af76855ff80` |
| `tests/validated-store-bootstrap.test.mjs` | `39cb459f919e3591bf2617f2a6086457a65358b0ac6c0b8f241047ce4ab3015a` |

Nenhum arquivo de runtime, dado real, infraestrutura ou configuração operacional foi alterado nesta revisão.
