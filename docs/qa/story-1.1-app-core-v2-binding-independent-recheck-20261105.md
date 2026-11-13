# Rechecagem independente — vínculo entre runtime e store V2

**Data:** 2026-11-05  
**Resultado:** FAIL parcial — a correção bloqueia os cenários anteriores, mas um getter da composição ainda permite trocar o store após a validação. Sem gate operacional.

## Cenários corrigidos

Os testes em `tests/app-core-v2-independent.test.mjs` e `tests/app-core-v2-integration.test.mjs` passaram **12/12**, incluindo bancos distintos, cópia do runtime ou do store, runtime forjado, getters no store forjado não invocados, segundo descritor no mesmo arquivo e um hardlink. As verificações comparam os hashes dos estados protegidos antes e depois da recusa. Os dois testes HTTP de concorrência do SES e troca de contato também passaram.

## Achado HIGH — getter troca o store após checagem de vínculo

O core avalia `internal.store` três vezes: no `assertRuntimeStoreBinding`, na checagem de composição e na escolha do store. Em fixture com runtime do banco A e manutenção ativa no banco B, um getter de `internal.store` devolveu A nas duas primeiras leituras e B na terceira. A validação do WeakMap passou; um POST autenticado de criação de contato no banco B retornou **HTTP 201**, embora o banco B estivesse em manutenção. A admissão e o lease eram executados no banco A.

Reprodução: `node --test tests/app-core-v2-accessor-qa.test.mjs` terminou **1 teste, 1 falha**, porque a resposta foi 201 e o teste espera 503. O teste é intencionalmente negativo até a correção. Uma recusa da composição antes de qualquer mutação também satisfaz a propriedade esperada e exigirá adaptação do teste.

A entrada manipulada pertence à composição interna e não vem do HTTP. Não há evidência de exploração operacional; a factory pública de produção continua fechada. Os testes usam bancos temporários e servidor loopback, sem provedor ou dados reais.

**Correção recomendada:** capturar e validar uma única vez os descritores das propriedades da composição interna antes de qualquer efeito, rejeitar accessors e propriedades não previstas em limites confiáveis e usar somente as referências capturadas. Testar getters alternantes para store e runtime e verificar estado protegido, operação de startup, leases e conteúdo dos dois bancos antes/depois. Proxies e código privilegiado continuam fora da prova de isolamento do host.

## Proveniência

| Arquivo | SHA-256 |
| --- | --- |
| `server/app-core.mjs` | `1727c060c10ff16018f1f25533cf810fcee7091fc41894fe17d48e72996dd05d` |
| `server/operation-runtime-v2.mjs` | `785caf251cfa97f6fb3bf823fe5888e7b47d0cdb7725967281e941b3c3c5b87e` |
| `tests/app-core-v2-independent.test.mjs` | `93fac778c2df55ab77e6570e951fc4878c183a3e0eadcb62e3c367b8f49186b3` |
| `tests/app-core-v2-accessor-qa.test.mjs` | `cc34fb5b500124d3b83e6bc4b9a6040e0dba8737763f7474a02c45c1d6590734` |
