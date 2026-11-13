# Story 1.1 — rechecagem independente do ciclo HTTP SES V2

- **Data:** 2026-11-05
- **Resultado:** PASS parcial para o cenário de POST completo e para os casos de fechamento exercitados; não é liberação para integração ou uso operacional.
- **Escopo:** Express e sockets em loopback, banco SQLite temporário e transporte sintético; sem serviço externo ou base operacional.

## Resultados

Repeti o ensaio independente do [parecer anterior](story-1.1-ses-v2-http-lifecycle-independent-20261105.md), com `express.json()` antes da admissão e espera assíncrona. Antes da espera o POST estava completo e `req.destroyed=false`; depois, `req.complete=true`, `req.destroyed=true`, `req.aborted=false` e a resposta permanecia aberta. Desta vez `claimSesTest` passou; a tentativa foi terminada explicitamente como `not_started` e o trabalho e lease foram liberados. O transporte não recebeu chamada.

`node --test tests/maintenance-v2.test.mjs` terminou **20/20, exit 0**. Além do caso anterior, os testes novos usam socket em loopback para desconexão antes e depois de `markStarted`: trabalho pendente impede release; após início, a fixture registra `uncertain` antes de finalizar trabalho e lease. Um corpo incompleto abortado é rejeitado pelo parser antes da admissão. Esses são cenários simulados com socket local; não demonstram cancelamento ou resultado de chamada externa.

A API captura o cookie da requisição admitida, bloqueia input extra, confere o mesmo objeto/cookie e revalida a sessão antes do início nos cenários cobertos. Ela depende de middleware confiável para chamar `beginHttpWork` e `endHttpWork` corretamente, e ainda não está ligada ao handler ou worker reais. A verificação de `httpOpen` após o claim não fornece cerca atômica entre a checagem e uma chamada ao SES; autoridade, fencing, identidade de host e saída de manutenção permanecem não comprovados.

| Arquivo | SHA-256 |
| --- | --- |
| `server/maintenance-v2.mjs` | `33de0a13a25a36a246d0620a21d2a3c396d114e5404fefb0e9923dfff96fbedb` |
| `tests/maintenance-v2.test.mjs` | `5648ce482b4b043cdeaa17e50e559ca71c8db118cca43254f787afaa9779b222` |

Nenhum runtime, base operacional ou gate foi alterado por esta revisão.
