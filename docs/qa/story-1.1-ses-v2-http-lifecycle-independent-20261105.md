# Story 1.1 — rechecagem independente do ciclo HTTP SES V2

- **Data:** 2026-11-05
- **Resultado:** FAIL parcial para uso com requisição HTTP real após espera assíncrona; o módulo ainda não está integrado.
- **Escopo:** Express em loopback, dados sintéticos, banco temporário com migrations até 0004 e transporte fake. Nenhum serviço externo, envio ou base operacional foi usado.

## Regressão reproduzida — encerramento normal do corpo tratado como aborto

No Node/Express observado nesta fixture, `express.json()` concluiu um POST normal com `req.complete=true`, `req.aborted=false` e `req.destroyed=false`. Enquanto o handler aguardava 50 ms, o evento `close` normal de `IncomingMessage` ocorreu e `req.destroyed` passou para `true`, com `req.complete=true`, `req.aborted=false` e `res.destroyed=false`. A resposta ainda estava aberta.

Na mesma requisição, o módulo real já havia concedido capability e iniciado `beginHttpWork`; após a espera, `claimSesTest` recusou com `Teste indisponível.` porque `httpOpen` exige `!request.destroyed`. Nenhum job de teste foi criado e nenhum provedor chamado. Isso demonstra indisponibilidade no cenário exercitado; não demonstra vazamento ou envio indevido. A fixture usa `express.json()` antes da admissão, como o middleware atual de `server/app.mjs`.

Os testes existentes simulam eventos HTTP com objetos artificiais e cobrem `close` normal com `complete`, mas não atualizam `destroyed` como o objeto HTTP real observado. Recomendação: distinguir corpo concluído de interrupção prematura, usar estado da resposta e eventos apropriados, e testar com sockets em loopback: requisição completa seguida de espera, close/aborto antes do corpo completo, desconexão com resposta ainda pendente, encerramento após `markStarted` e resolução incerta. Não interpretar fechamento de resposta como cancelamento comprovado de trabalho já iniciado.

## Escopo anterior e limites

A nova API captura o cookie do objeto admitido, recusa campos extras como `sessionToken` no input e verifica igualdade do cookie antes de claim/início; o trabalho pendente e tentativa `prepared` impedem release nos testes existentes. Isso trata o cenário anterior de token fornecido separadamente nos casos examinados, mas depende de composição interna confiável e não prova que toda integração futura fornece o objeto correto.

`node --test tests/maintenance-v2.test.mjs`: **16/16, exit 0**. O módulo continua sem conexão ao worker/handler real, sem autoridade de host, fencing no início efetivo do envio ou gate operacional. O replay de sessão, concorrência de processos e encerramento de uma chamada externa real não foram comprovados por este ensaio.

| Arquivo | SHA-256 |
| --- | --- |
| `server/maintenance-v2.mjs` | `698d17992463e5b0df4af6032c73a6ecb059d7d6c73b8b183a1a40d95f799242` |
| `tests/maintenance-v2.test.mjs` | `8639d169bddde0e4caa9cd362313165d44186dfabfeb570fc64aa4287cad7f40` |
| `server/app.mjs` | `63e211465f477ab1312b730d184cd6b943fc59446090f687e838649467c9902e` |

Nenhum arquivo de runtime ou dado operacional foi alterado nesta revisão.
