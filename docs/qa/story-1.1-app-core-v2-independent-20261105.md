# Revisão independente — integração do core V2

**Data:** 2026-11-05  
**Resultado:** FAIL parcial para a vinculação do runtime ao store. Não é gate operacional.

## Achado HIGH — manutenção consultada em banco diferente daquele que recebe escrita

`createAppCore` aceita `internal.store` e `internal.operationRuntime` separadamente, sem verificar que o runtime foi construído para o mesmo store/conexão. Em duas fixtures SQLite com schema 0004, ativei manutenção no banco B e construí o core com store B e runtime vinculado ao banco A, que estava fora de manutenção. Um POST autenticado para criar contato no banco B retornou **HTTP 201**, apesar de a manutenção em B estar ativa. A admissão consultou e registrou lease em A, enquanto o handler escreveu em B.

O teste [`tests/app-core-v2-independent.test.mjs`](../../tests/app-core-v2-independent.test.mjs) reproduz o erro; a execução resultou em 2 testes aprovados e 1 falho (`201 !== 503`). O teste é intencionalmente negativo até o rework. Na correção, recusar a combinação de store/runtime incompatível **antes de adquirir startup ou alterar qualquer banco** também é uma solução correta; o teste deve ser adaptado para aceitar essa recusa antes de iniciar o servidor.

A combinação foi construída por chamada interna confiável em fixture. Não demonstra acesso por HTTP para selecionar stores, bypass na factory pública, exploração operacional ou impacto na base real. Não foram testados aliases ou hardlinks entre conexões: não se deve presumir que duas conexões distintas ao mesmo inode satisfazem a propriedade de identidade transacional. O bootstrap público de produção segue fechado.

**Recomendação:** construir store e runtime juntos em uma composição privada e vinculá-los a uma capability opaca de identidade imutável; validar correspondência antes de qualquer efeito. Não aceitar um booleano ou identidade informada por chamada HTTP como prova. Testar store e runtime de bancos distintos, duas conexões para um mesmo banco/alias/hardlink, troca posterior e ausência de mutação em falha. Essa vinculação não substitui fencing ou proteção física do arquivo.

## Outros testes

No mesmo arquivo, duas chamadas concorrentes ao teste SES resultaram em um único aceite, uma tentativa e um envio sintético; a segunda foi recusada. Na troca do contato proprietário durante o diagnóstico assíncrono, o envio sintético não ocorreu e a requisição recebeu `503`. Os testes não chamaram SES/SMTP real, não comprovam quotas reais ou isolamento do host. Uma suspeita inicial de duas respostas com o mesmo job não se confirmou: o endpoint impede novo teste para a mesma campanha e contato.

Antes de adicionar o teste negativo, `node --test tests/app-core-v2-integration.test.mjs tests/app-core-v2-independent.test.mjs tests/maintenance-v2.test.mjs tests/operation-runtime-v2-independent.test.mjs` passou 51/51 com fixtures, Node local e sem rede externa. Não houve ensaio exaustivo de quotas, aliases, processos externos ou recuperação operacional.

## Proveniência

| Arquivo | SHA-256 |
| --- | --- |
| `server/app-core.mjs` | `fe053f977ae89011334fccc66938e3e64f4efb9c6da15e0a39efc134529ab70b` |
| `server/operation-runtime-v2.mjs` | `3b7785848ac2ba0f580e9d824c44dfe263007c6854c28f565db7ab2770662d71` |
| `tests/app-core-v2-integration.test.mjs` | `bfe5105478f86683ae1fc9a17e6221c7724c667851ca95b65b4d8a37a722b470` |
| `tests/app-core-v2-independent.test.mjs` | `ade9c923d4a4e043036c37ebbdb0532df081f0cd1de6fe97ca8d9b8bd7edbf9f` |

Somente fixtures em diretórios temporários e HTTP em loopback foram usados. Nenhum código de runtime, dado operacional ou recurso AWS foi alterado.
