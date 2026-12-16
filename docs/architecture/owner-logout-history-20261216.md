# Story 1.1 · Reabertura após logout do titular

**16/12/2026 · Lote U · Bloqueado no formato 0019 com checkpoint V2.**

O caso é um login criado depois da gênese selada, seguido de revisão ou aprovação e da revogação dessa sessão. A [reprodução do histórico](../../server/intake/owner-revision-history.mjs) precisa demonstrar cada transição até a ponta confirmada. O banco final identifica a revogação, mas perdeu a informação necessária para reproduzir a primeira transição. A verificação continua recusando a reabertura nesse caso. Esta análise não altera o protocolo, a seleção nem as permissões.

## Qual prova falta

1. No [login](../../server/intake/operational-auth-domain.mjs), o servidor sorteia 32 bytes. A representação hexadecimal entra em `sessions.token` e `login_operations.session_token`. O identificador da operação deriva do escopo e do UUID. A impressão do pedido de login deriva do e-mail. Nenhum dos dois depende do segredo sorteado.
2. A [raiz global V2](../../server/intake/main-checkpoint-v2.mjs) depende das duas tabelas e do índice `read_sessions_token_v1`. O [índice](../../server/intake/schedule-index-catalogue-v2.mjs) usa a chave da linha inteira e sua imagem autenticada, além do [prefixo protegido](../../server/intake/readset-index-catalogue-v2.mjs). Trocar o token pelo HMAC de logout mudaria as três contribuições. A divergência começaria na raiz do login e alcançaria as revisões feitas com a sessão ativa.
3. No logout, o servidor remove a sessão. O [gatilho de revogação](../../server/auth-session-schema.mjs) zera a referência com `NULL` e conserva o login como `revoked`. O recibo de logout mantém a impressão do token no domínio `posta/auth/logout-token-fingerprint/v1`, o UUID do logout e a identificação da chave. Isso permite verificar um pedido repetido que apresente o mesmo token. Não fornece a imagem histórica das linhas nem um vínculo explícito ao UUID do login. Mesmo com um único login e um único logout, conhecer essa associação não recompõe as raízes.
4. O [diário](../../server/intake/journal-schema.mjs) autentica em cada posição a raiz global pelo [encadeamento de compromissos](../../server/intake/freshness-journal-verifier.mjs). A autoridade confirma a ponta. Nenhum desses registros contém as contribuições históricas das duas tabelas e do índice. A [captura de alterações](../../server/intake/main-checkpoint-v2-change-capture.mjs) é consumida na transação. A [árvore](../../server/intake/persistent-row-multiset-v2.mjs) e o [índice persistente](../../server/intake/ordered-index-v2.mjs) removem as entradas antigas. O [recibo de raízes de leitura](../../server/intake/main-checkpoint-v2-gateway.mjs) depende da conexão e da raiz corrente.

Falta uma representação autenticada e reproduzível da sessão que participou da raiz anterior, sem depender da credencial revogada. O par selado antecede esse login. Um novo login também não repõe sua prova. Não procurar segredos em páginas antigas ou no WAL, não aceitar o cookie revogado como insumo e não pular a raiz intermediária. Comparar somente a ponta deixaria passar uma mudança indevida desfeita antes do logout.

## Alternativa mínima para decisão de arquitetura

Para uma **nova geração**, separar a credencial apresentada pelo cliente da referência autenticada que participa do checkpoint. A referência seria derivada do segredo com chave e domínio próprios, sem servir como credencial. A mesma referência precisaria identificar a sessão nas duas linhas e no índice desde o login. O histórico preservaria o vínculo da referência com o UUID do login, titular, validade e operação de revogação. A remoção da sessão ativa continuaria imediata. A reprodução poderia assim recalcular todas as raízes sem recuperar o segredo.

Antes de definir o formato, resolver a repetição de login com resposta perdida. Hoje o servidor devolve o token da sessão ativa na repetição. Uma referência irreversível sozinha não permite essa resposta. Exigir também que nenhuma entrada aceite a referência como cookie, que duas sessões simultâneas do titular possam ser distinguidas e que a auditoria encerre a validade na posição exata da revogação. Uma mudança dessas requer revisão do contrato de autenticação, do catálogo, dos índices, do checkpoint e da migração. Não há conversão retroativa dos compromissos V2 já publicados por simples troca de valor. Nenhum novo formato foi implementado.

## Evidência local

Em Linux isolado e sem rede, quatro casos dirigidos passaram no [histórico de revisão](../../tests/owner-revision-history.test.mjs) e no [domínio de autenticação](../../tests/operational-auth-domain.test.mjs). A reabertura com login ativo funcionou. A remoção do token por logout e uma alteração temporária em outra tabela causaram as recusas esperadas. O teste de impressão verificou a estabilidade do HMAC. A autoridade era sintética. Esses testes não demonstram reabertura bem-sucedida após revogação.

```sh
node --test --test-name-pattern='closed owner reopens|no remaining token|temporary foreign table mutation|logout fingerprints' tests/owner-revision-history.test.mjs tests/operational-auth-domain.test.mjs
```
