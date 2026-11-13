# Revisão independente — ADR-017 integração de manutenção V2

- **Data:** 2026-11-05
- **Resultado:** CONCERNS; contrato requer ajuste antes da implementação conjunta.
- **Escopo:** revisão estática de ADR-017, ADR-014/016 e código local, sem execução do servidor nem alteração de runtime ou dados operacionais.

## HIGH — ordem de `markStarted` e guard fechado não é executável

A seção 5 da ADR determina migrar ambos os caminhos para `claim`/`markStarted`/`finish`, que o guard recuse incondicionalmente até existir enforcement e, nesse caso, finalize `not_started` quando nenhuma chamada começou. Em `maintenance-v2.mjs`, porém, `markStarted` marca `state.started=true`, e `finish(..., 'not_started')` recusa se esse estado for verdadeiro. Uma integração que interprete a ordem listada como `markStarted → guard fechado → finish(not_started)` deixará `prepared` e lease bloqueantes, apesar de saber que o adaptador não foi chamado.

O contrato deve exigir que o guard negue **antes** de `markStarted`. Na futura implementação que permita chamada, a verificação final, marcação e início devem ocorrer sob a exclusão comprovada descrita na ADR-014; se ocorrer falha depois de `markStarted`, `not_started` só deve ser possível mediante prova estrita de que a chamada não começou. Testar ambas as ordens e resultado de commit incerto; não simular que a marca isolada cerca o adaptador.

## MEDIUM — referência atual do adaptador escapa da factory

`server/app.mjs` devolve `emailProvider` no objeto de `createApp`; o adaptador possui `send`. A ADR exige que o guard seja o único detentor do adaptador real, mas não identifica a remoção dessa saída pública/interna nem o tratamento dos testes que a consultam. O contrato deve exigir que a API retornada exponha somente diagnóstico seguro, não o objeto com capacidade de envio; também deve inventariar qualquer novo import/callsite e limitar fakes a harness inacessível por configuração externa. Não há evidência de que uma requisição HTTP hoje consiga obter essa referência.

## MEDIUM — vínculo da inspeção de bootstrap ao arquivo usado

Inspecionar por caminho em modo somente leitura e depois reabrir em escrita pode alcançar arquivo, WAL ou diretório substituído entre etapas. A ADR-017 pede inspeção antes da escrita e remete à ADR-014, mas precisa dizer expressamente que a identidade/estabilidade física e exclusão devem persistir desde inspeção até abertura, transação da operação `startup` e inicialização; em ausência de prova, a admissão operacional falha fechada. `stat`, `O_NOFOLLOW` ou sucesso de um teste de fixture por si só não eliminam a corrida de SQLite. Uma fixture pode testar detecção, não provar que o host impede o bypass.

## MEDIUM — exclusão também deve abranger fontes de supressão

O texto exige revalidação dentro da seção do guard, porém deve tornar explícito que os caminhos concorrentes de descadastro, eventos e demais mutações relevantes participam da **mesma** exclusão, e que o guard a detém até o ponto efetivo de início do adaptador. Um lock observado apenas pelo worker permite que uma supressão confirmada por outro caminho ocorra entre a checagem e a chamada. Adicionar cenário entre processos com descadastro/claim/início, distinguindo resultado aceito antes da barreira de requisição não recebida ou erro; não manter transação SQLite aberta durante I/O como substituto para fencing.

## Demais verificações

A busca atual encontrou duas chamadas de `emailProvider.send` em `server/app.mjs` (teste SES e worker) e um uso diagnóstico de `createEmailProvider` em `scripts/check-ses.mjs`; `server/provider.mjs` também expõe a factory. O documento identifica os dois caminhos presentes, mas a revisão não prova ausência de futuros callsites ou exclusão de processo antigo. O bootstrap síncrono atual abre o banco e adquire lease legado; migração 0004 e nova função V2 ainda não substituem esse caminho.

| Arquivo | SHA-256 |
| --- | --- |
| `docs/architecture/decisions/ADR-017-integracao-manutencao-v2.md` | `6fa7905cafb7f18b5c77e8b2116f020ea5b5081d580310e3c413e9a88ec5fb3a` |
| `docs/architecture/decisions/ADR-016-identidade-operacoes-e-tentativas.md` | `044feb58038b6e5f651fd3505fc1b5238659a1e54be99496ee9c728451351f32` |
| `server/maintenance-v2.mjs` | `33de0a13a25a36a246d0620a21d2a3c396d114e5404fefb0e9923dfff96fbedb` |
| `server/app.mjs` | `63e211465f477ab1312b730d184cd6b943fc59446090f687e838649467c9902e` |
| `server/db.mjs` | `96854181934fc879d8f66a4e3c58a3344611efd48cff49074b1a61b24c93fd4a` |
| `server/provider.mjs` | `b603bfeae0e68fa97eac4f780e0915d5bc2ef37f43e23ad10cd998360d5eaf52` |

Não houve teste de host, provider, credenciais, restauração ou deploy; ausência de outros achados não prova que o contrato completo esteja seguro.
