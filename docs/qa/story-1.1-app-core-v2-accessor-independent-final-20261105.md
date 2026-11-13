# Rechecagem independente — captura de composição V2

**Data:** 2026-11-05  
**Resultado:** PASS parcial nos cenários de vinculação e getter dos pareceres anteriores; não é gate operacional.

`createAppCore` agora captura descritores de dados da composição e das opções antes de validar o vínculo e acessar o banco. A propriedade `store` não é relida do objeto original: o teste que antes devolvia HTTP 201 após getter alternante agora rejeita a composição antes de invocar o getter ou alterar os estados protegidos dos bancos. `operationRuntime`, fábrica, guarda e ambiente também recusam getters e proxies nos cenários testados.

O comando `node --test tests/app-core-v2-accessor-qa.test.mjs tests/app-core-v2-independent.test.mjs tests/app-core-v2-integration.test.mjs tests/operation-runtime-v2-independent.test.mjs` passou **18/18**, exit 0. Ele cobre bancos distintos, store/runtime clonados, conexões distintas ao mesmo arquivo e hardlink, alteração da composição após captura, identidade alterada durante o carregamento assíncrono, e SES concorrente. Testes de estado protegido antes/depois não encontraram alteração nas recusas examinadas.

Executei também sete verificações independentes da captura de descritores: getters não enumeráveis de store/runtime/env, chave Symbol, proxy revogado, proxy com trap e objeto sem protótipo com propriedade não enumerável. Os casos inválidos foram recusados, o objeto de dados foi capturado e congelado, e nenhum getter ou trap foi invocado.

**Limites:** testes locais com SQLite temporário e HTTP loopback. O congelamento do store não é sandbox contra código privilegiado que retém a conexão bruta; não prova proteção contra substituição física, sincronização de arquivos, fencing, credenciais ou isolamento do host. A aplicação pública de produção permanece fechada e o caminho legado do core de desenvolvimento ainda existe. Nenhum dado operacional ou recurso AWS foi acessado.

| Arquivo | SHA-256 |
| --- | --- |
| `server/app-core.mjs` | `f11ed593d9606e487f627dd5bd11f44eca5a380edb37b74c7aff106633cf3923` |
| `server/operation-runtime-v2.mjs` | `2d5be90b6924a5c461d29e16419f68739aa86242a4abba8e2fadd2aac829ad99` |
| `server/plain-data.mjs` | `69de74c284f3c1e3ddad3010214a277008a5a55b32d671f2ee6bf41ecee4beae` |
| `tests/app-core-v2-accessor-qa.test.mjs` | `ef3fe967742e48417a2a6de94cdd8974048c83ad769c7e4a124a4fd1e83a5f28` |
| `tests/app-core-v2-independent.test.mjs` | `93fac778c2df55ab77e6570e951fc4878c183a3e0eadcb62e3c367b8f49186b3` |
