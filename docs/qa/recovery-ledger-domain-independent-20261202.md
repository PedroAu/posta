# Revisão independente: recuperação e domínio

Revisão de 02/12/2026 para as Stories 1.1 e 0.2, conforme ADR-018. Não altera o status de prontidão operacional.

## Ledger e publicação de recuperação

Foram revisados `posta_generation_ledger.py`, `publish-supervisor-recovery.py`, a seleção do manifesto no entrypoint e os pontos de contenção do bootstrap. A reivindicação usa criação exclusiva por digest de predecessor, sincroniza arquivo e diretório, mantém o predecessor intacto e verifica a cadeia e seus pins. O resultado admite repetição idêntica e recusa substituição. O publicador possui lock entre processos e publica o manifesto depois da solicitação; a retomada de publicação interrompida restaura somente uma solicitação já consumida pela cadeia.

Quatro contraprovas independentes em `tests/qa_recovery_publication_test.py` passaram:

- Dois publicadores em processos distintos: enquanto o primeiro mantém o lock, o segundo não chega à callback de contenção.
- A segunda prova de contenção falha: o manifesto anterior permanece e nenhum pedido novo é publicado.
- Exceção depois da publicação do manifesto: a repetição conserva os mesmos bytes de pedido e manifesto.
- Escrita interrompida depois de 17 bytes de uma reivindicação: o arquivo parcial permanece e impede nova publicação.

Os oito testes existentes de `posta_generation_recovery_ledger_test.py` também passaram, incluindo disputa entre candidatos, sucessão sem ramificação, replay, alteração do predecessor, fsync incerto e resultado imutável. Os quatro testes existentes do publicador passaram na primeira execução da revisão. As fixtures destes testes substituem as funções de abertura dos diretórios por caminhos temporários e usam o UID local; não constituem prova de permissões root, cgroups ou contenção real. A proteção de diretórios, arquivos sem symlink e identidade foi revisada por código. O ensaio integrado de infraestrutura permanece a evidência necessária para essas propriedades.

## Domínio e transação

A decisão de domínio permanece em WeakMap interno e seleciona callback síncrono fixo. O executor oferece somente SQL da allowlist e o savepoint interno fixo, sem COMMIT ou ROLLBACK da transação inteira. A verificação de posse antes/depois do callback e a revogação da visão preservam o marcador externo sem destruir o savepoint usado para resultado `rejected`. O ajuste foi considerado coerente com esse limite de confiança; não concede uma API de callback arbitrário ao cliente HTTP.

O adaptador HTTP revisado não importa banco nem handles de autoridade. O coordenador deriva tenant e ator da sessão e os revalida dentro da transação. O domínio normaliza a evidência, vincula UUID e conteúdo, preserva resultado rejeitado e tombstone, e mantém sessões legadas válidas conforme expiração.

Comando focado executado:

```sh
DOTENV_CONFIG_PATH=/dev/null node --test tests/operational-main-coordinator-context.test.mjs tests/intake-async-commit-executor.test.mjs tests/async-commit-transaction-boundary.test.mjs tests/consent-api.test.mjs
```

Resultado: **67 testes aprovados, sem falhas ou skips**. Log: `/tmp/posta-qa-domain-review.log`. A execução cobre o adaptador HTTP/CLI com transporte de fixture; não comprova FD7 autenticado por launcher, cliente Unix impostor ou recuperação do entrypoint V2 em processos instalados. A seleção explícita do modo de recuperação antes de abrir FD7 continua dependência de integração discutida com arquitetura.

## Hashes revisados

```text
91a7327b440d0fe9c9f1e8fc76c3722254c11a4562ee22f55b6b0f12e375bcb5  scripts/posta_generation_ledger.py
37e4e9e841166d60176a661c79c29797c7e36c66a138a28bca7916f290233a71  scripts/publish-supervisor-recovery.py
53f2be137c313d9111d8cb934d7c6595ef4fe4ea38d45055a104051a2543848b  tests/qa_recovery_publication_test.py
e69c26a3665b79756d03a713913cbeb763315ad47c961a7dc9117a7b8f14e5dd  server/intake/async-commit-executor-engine.mjs
8bc4c8ead25116541719df963a8cfddd6f5d7d3b5b3b71c881c8ea8d03920e11  server/intake/operational-main-coordinator-context-engine.mjs
cc60e3b939919ba64845d857d4dc689fbb1350ad3344e6a12e22af0306eb5189  server/intake/operational-consent-domain.mjs
9cb3bd69daf378213c5b8c6b3bfd325be2859bf711fb1a32b996ee81b5ba26ce  server/intake/operational-domain-channel.mjs
8915acedb1587d21484311247b19058c3bcb629586648ee4a26f34f84b639aaf  server/operational-application.mjs
```

Parecer favorável ao recorte revisado, sem achado bloqueante confirmado. Não conclui implantação, envio, agendamento, recuperação integrada ou aceite do ingresso real.

## Re-QA do canal FD7 e da recuperação contida

Na rodada posterior, `qa-operational-domain-failures.test.mjs`, o contexto principal e o codec somaram **29 testes aprovados**. Foram acrescentadas contraprovas de erro de autorização com resposta sanitizada e canal ainda utilizável; perda de resposta sem retransmissão automática e com retirada definitiva do canal; duas chamadas diretas concorrentes sem corromper a sequência da primeira; e erro incerto com fechamento das duas pontas e recusa do pedido seguinte. O teste de autorização principal agora inclui proprietário de outro tenant, com o mesmo email, e uma sessão de tenant demo: submit, inspect e close são recusados antes de qualquer chamada à autoridade. Log: `/tmp/posta-qa-fd7-regressions.log`.

As rotas preservam UUID, consulta, close e a validação de origem do caminho produtivo legado. A fila HTTP serializa chamadas, sem considerar cancelamento do cliente como prova de inexistência de efeito. Login/logout e demais rotas ainda não migradas continuam indisponíveis explicitamente.

O ledger e o publicador mantiveram os hashes acima, e os 12 testes de ledger/contraprovas foram reexecutados com sucesso. A evidência `operational-v2-contained-recovery-20261202.json` (recovery4) foi conferida: todos os hashes de fontes registrados correspondiam aos arquivos locais no momento da revisão. Predecessor e sucessor conservam dirty, inode main, cabeça completa, auditoria única e época única. Há novas InvocationIDs, resultado `reconciled`, apenas uma reserva e uma confirmação; a recuperação acrescenta somente observe e observeHead. Todas as units finais estão sem MainPID, com supervisor final inativo/success. Units encerradas por contenção aparecem como failed/signal, o que não deve ser confundido com serviços ainda ativos.

Essa evidência tem `fixtureEntrypointAdapted=true`, autoridade sintética via mTLS, `productionReady=false` e `recoveryMutationRefused=false`. O último campo indica que o ensaio positivo não demonstrou a recusa de mutação; a contraprova negativa é outra execução. Nenhum resultado aqui comprova o FD7 autenticado entre processos nem ingresso produtivo completo.

```text
0511b96bfd5c71c1873e99479054d0671af3136987068348577bcbafb100f6ee  tests/qa-operational-domain-failures.test.mjs
57f7ea20d4825a6df8e4cb2030b3f9c079afb323829e2ba40629e1a72339803f  tests/operational-main-coordinator-context.test.mjs
104829fb6f553568afcc19eb481aebef734c76c72a415dd812cfc5321f9ff329  docs/qa/operational-v2-contained-recovery-20261202.json
```
