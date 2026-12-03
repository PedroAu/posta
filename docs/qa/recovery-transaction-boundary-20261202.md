# Recuperação e autoridade V2 — 02/12/2026

Escopo compartilhado das Stories 1.1 e 0.2. Este incremento corrige a execução local de recuperação e prepara a autoridade V2; não habilita ingresso, exclusão SQS ou envio e não comprova o corte AWS.

## Defeitos corrigidos

O contexto gravável do coordenador mantinha `BEGIN IMMEDIATE` durante toda a sua vida. Agora autentica o journal em uma transação curta e encerra essa transação antes de devolver a capability privada. O status distingue a validação realizada (`journalValidationObserved`) de uma barreira atual: `journalVerified`, `journalAuthenticatedUnderCurrentWriteBarrier` e `sqliteWriteBarrierHeld` permanecem falsos. O banco não é exposto ao chamador.

As rotinas `reconcileCommitted`, `installRecoveryBarrier` e `reconcileUncommitted` também aguardavam chamadas de autoridade com transações SQLite abertas. Agora fazem a inspeção local, encerram a transação, chamam a autoridade e verificam novamente identidade e conteúdo do journal. O cancelamento local usa uma transação curta somente depois de observar a reserva em `CANCELLING`; sua confirmação remota ocorre após o commit local.

Cada intervalo remoto compara a revisão da conexão e do banco, além do head autenticado. `total_changes()` identifica alterações da própria conexão; `PRAGMA data_version` identifica commits de outras conexões, inclusive alteração seguida de restauração do mesmo conteúdo. Essa distinção segue a [documentação SQLite](https://www.sqlite.org/c3ref/total_changes.html) e o [contrato de data_version](https://www.sqlite.org/pragma.html#pragma_data_version). Esses indicadores detectam mudanças; não substituem a contenção externa contínua exigida pela ADR-014/ADR-018.

Uma transação alheia aberta durante a espera não é desfeita pelo executor. Resposta perdida após commit local mantém a execução incerta e não permite ACK. As rotinas de recuperação continuam sendo de uso único: observar sucesso não libera uma nova mutação automaticamente.

## Validação executada

- Sete testes novos verificam as três fronteiras de autoridade sem transação, preservação de transação alheia, mudança local, mudança/restauração por outra conexão e incerteza após o commit de cancelamento.
- Os sete testes novos e os 33 existentes do executor passaram: **40/40**.
- Os 12 testes do contexto gravável passaram; os 15 testes Python do pacote também passaram.
- Prova Linux separada: **52/52** testes Node, zero falhas, em **Node 22.23.5**. Foram executados os arquivos `async-commit-transaction-boundary.test.mjs`, `intake-async-commit-executor.test.mjs` e `operational-writable-coordinator-context.test.mjs` com usuário `1000:1000`, rede desabilitada, filesystem e fontes somente leitura e `/tmp` descartável. Container e diretório temporário foram removidos e a remoção foi verificada pelo executor do ensaio. Nenhum `.env`, banco ou volume operacional foi usado.
- Revisão independente do recorte de recuperação não identificou P1/P2 residual. A revisão não concede aprovação operacional da story.

Comando dirigido reproduzível, em runtime Node compatível com `package.json`:

```sh
node --test tests/async-commit-transaction-boundary.test.mjs \
  tests/intake-async-commit-executor.test.mjs \
  tests/operational-writable-coordinator-context.test.mjs
```

## Finalização administrativa V2

Foi implementada a transação que conclui a passagem de geração já registrada. Ela condiciona, em uma única operação, os roots principal e DLQ em `HANDOVER`, os dois registros `GENV2`, o recibo da passagem, o genesis do journal, a cabeça DLQ e a ausência de owner/reserva. Na forma `USED`, também exige a operação anterior em `ACKNOWLEDGED`. Somente com essas condições muda os roots para `ACTIVE`, o journal para `CONFIRMED` e a DLQ para `READY`.

Os testes encontraram e corrigiram dois casos: a forma `INITIAL` agora recusa atributos de reserva remanescentes antes da atualização; uma resposta com índices ausentes retorna `UNCERTAIN` sem lançar erro. A declaração assinada não comprova os pré-requisitos de corte: contenção, selos dos journals e reconciliação continuam exigindo evidência independente. O módulo constrói a transação, mas não a executa na AWS nem concede gates operacionais.

**DynamoDB Local: 6/6 testes aprovados.** O ensaio executou as expressões reais de finalização `INITIAL` e `USED` (incluindo remoção dos atributos da reserva) e recusou atributos extras em `INITIAL`, operação usada sem confirmação, owner ativo e reserva ativa. Os casos negativos verificaram que roots, journal e DLQ permaneceram em `HANDOVER`, sem atualização parcial. O ensaio final publicou o emulador somente em `127.0.0.1:18000`, usou credenciais/dados sintéticos e removeu tabelas e contêiner ao terminar. Isso comprova as expressões no emulador, não IAM, durabilidade ou identidade física na AWS.

Arquivos adicionais: `server/intake/operational-authority-handover-finalization-v2.mjs`, `tests/operational-authority-handover-finalization-v2.test.mjs` e a decisão correspondente em `docs/architecture/decisions/ADR-018-autoridade-externa-frescor.md`.

## Backend principal e vínculo por operação V2

`createOperationalV2InspectedDynamoAuthority` reutiliza o core CAS existente por uma factory V2 explícita. Exige bindings V2 resolvidos e handover verificado, conta/região/tabela correspondentes, execução Lambda/produção, deadline e guarda síncrona. Cada escrita condiciona o root principal `ACTIVE` e os bytes/hash exatos do `GENV2` na mesma transação; cada leitura consulta esses registros junto com o estado da operação. A identidade física da tabela é inspecionada antes e depois, sem tratar essas observações como contenção contínua. A estratégia é de uma tentativa; falha ou resposta perdida deixa o backend incerto.

A revisão encontrou e fechou o vínculo dos arquivos de confiança das testemunhas. O witness copia e valida `pinsBytes`, compara os quatro identificadores aos usados para conferir a assinatura e calcula o hash dos bytes exatos. O hash fica em um `WeakMap` associado ao objeto verificado; o resolver o transporta para os bindings e o guard o compara ao handover. Um hash arbitrário assinado, ou JSON equivalente com bytes diferentes, não pode representar o mesmo arquivo. Cópias simples de capabilities, getters/Proxy e alterações de comandos já retornados também não conseguem modificar os pins internos.

Os testes do backend usam um simulador transacional com alteração efetiva de estado. Cobrem reserva, confirmação, reobservação, root/GENV2 ausentes, guarda revogada antes do CAS, resposta perdida depois da gravação, retry incompatível, perda do ambiente permitido e identidade/digests divergentes. Não são chamadas AWS.

**Validação V2 em Linux/Node 22.23.5:** 29 testes, 26 aprovados e três opt-ins DynamoDB Local ignorados, zero falhas. Foram executadas as suítes do guard, backend, bootstrap host e finalização com rede desabilitada, usuário `1000:1000`, filesystem somente leitura e `/tmp` descartável. Nenhum `.env` ou dado real foi montado; container e diretório temporário removidos com verificação pelo executor. Os três opt-ins da finalização foram executados separadamente no emulador descrito acima. QA independente não encontrou P1/P2 residual nesse recorte.

A revisão posterior ampliou o mesmo teste feliz do backend para `reserve → observe PREPARED → confirm → observe CONFIRMED`, verificando as condições de root e `GENV2` nas duas escritas. Sobre esses bytes finais, backend e bootstrap passaram **18/18** em Linux/Node 22.23.5, novamente isolados e com limpeza verificada. A suíte geral também revelou uma fixture antiga do checkpoint principal que tentava `ROLLBACK` dentro da chamada remota; foi ajustada para exigir ausência de transação antes de abrir a transação alheia da contraprova. Os **18/18** testes desse módulo passaram no host.

Arquivos adicionais deste elo: `server/intake/inspected-dynamo-authority.mjs`, `server/intake/operational-v2-freshness-binding-guard.mjs`, `server/intake/operational-v2-signed-witness.mjs`, `server/intake/operational-v2-unified-witness-bindings.mjs`, `server/intake/operational-mediator-lambda-bootstrap.mjs`, `tests/operational-v2-freshness-binding-guard.test.mjs`, `tests/operational-v2-inspected-dynamo-authority.test.mjs`, `tests/operational-v2-mediator-host-bootstrap.test.mjs` e `tests/helpers/operational-v2-authority-fixture.mjs`.

## Gates finais do incremento

- `npm test`: **1.660 testes, 1.642 aprovados, 18 ignorados, zero falhas**. A primeira execução identificou a fixture antiga do checkpoint principal; após a correção e ampliação da confirmação V2, a suíte completa foi executada novamente e passou.
- `npm run test:python`: **388 testes, 384 aprovados, quatro ignorados, zero falhas**.
- `npm run lint`: aprovado, com quatro informações preexistentes fora deste recorte.
- `npm run typecheck`, `npm run build` e `git diff --check`: aprovados.

Os gates gerais foram executados no host com Node 25.8.1, fora do intervalo de `engines`; não qualificam sozinhos o runtime da release. As provas dirigidas Linux/Node 22.23.5 e DynamoDB Local têm o escopo indicado acima. Logs temporários: `/tmp/posta-sprint-v2-node-final2-20261202.log`, `/tmp/posta-sprint-v2-python-final-20261202.log`, `/tmp/posta-sprint-v2-lint-final2-20261202.log`, `/tmp/posta-sprint-v2-typecheck-final-20261202.log` e `/tmp/posta-sprint-v2-build-final-20261202.log`. Os hashes abaixo preservam o vínculo aos componentes mesmo após a remoção desses logs temporários.

## Limites e próximo elo

A prova usa SQLite real e autoridade simulada. Não testa latência de rede AWS, identidade IAM, contenção de credenciais SES, restauração completa nem o tempo máximo da verificação local de um journal de produção. O ensaio anterior do broker está registrado [separadamente](intake-broker-linux-20261202.md); o writer SQLite daquele ensaio não é a autoridade externa.

A análise da integração identificou que o runtime HTTP mutável existente é V1, enquanto a seleção atual da testemunha é V2. A finalização foi separada do registro da passagem e o backend principal ganhou entrada V2 própria, sem reinterpretar a seleção `CLOSED` como permissão para operar. Ainda é necessário integrar esse backend ao transporte V2, ao registro durável anterior ao despacho e à composição supervisionada antes de usar a fila real. O backend principal não conclui a integração operacional da DLQ ou do spool. A fase de infraestrutura atual permanece sem novas rotas ou permissões de escrita; nada foi implantado.

## Arquivos deste recorte

- `server/intake/async-commit-executor.mjs`
- `server/intake/operational-writable-coordinator-context-engine.mjs`
- `scripts/posta-intake-coordinator-context.mjs`
- `tests/async-commit-transaction-boundary.test.mjs`
- `tests/intake-async-commit-executor.test.mjs`
- `tests/intake-main-checkpoint.test.mjs`
- `tests/operational-writable-coordinator-context.test.mjs`
- `tests/helpers/run-operational-writable-context-crash.mjs`

Nenhuma alteração AWS ocorreu nesta rodada. Produção e envio continuam fechados.

## Bytes dos componentes validados

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/async-commit-executor.mjs` | `18bfe13e03fc813fc016188fdcf3ad10867712b177152b01b05ee75da70a98f0` |
| `server/intake/operational-writable-coordinator-context-engine.mjs` | `cd04fc0eb7f046f52bdf3d0cf9129695c08b52635d7fd511026ce744ce75462b` |
| `scripts/posta-intake-coordinator-context.mjs` | `21ea43a4914b30cd52096fd71e69cf49741586a6227153da9f6a55f446337a4f` |
| `server/intake/inspected-dynamo-authority.mjs` | `7c38bd58d04b0178135d8e94b1228cf16f9c22008ff946d5833e4f77f6f0098d` |
| `server/intake/operational-v2-freshness-binding-guard.mjs` | `f4f3ecd9fe1fb4e4962c5ea1fbb2a116603993b4937ac935e07a8719f7ff7d05` |
| `server/intake/operational-authority-handover-finalization-v2.mjs` | `588ca3e0b14ea9b5044440b3c7e8d06e9ffdb7ddcae2cfb0e5560dad4ed343c9` |
| `server/intake/operational-v2-signed-witness.mjs` | `c4569f588e0b75a099041a270cdfc9bdad5b9d87f8d3e3e3188bdb9662fa2986` |
| `server/intake/operational-v2-unified-witness-bindings.mjs` | `52c9cc84ae91588bf241680526b296638fcde7e2311ba4b0442b0b88d68f9616` |
| `server/intake/operational-mediator-lambda-bootstrap.mjs` | `7ae8064f4a6b4a1269177c519f1c2f5a944bebc3654c3bebc1f7108ffe515e93` |
| `tests/async-commit-transaction-boundary.test.mjs` | `1c398c6212922c696b5e15dcc1d2cc551c15420499f04efb8c58c34e8135d552` |
| `tests/intake-main-checkpoint.test.mjs` | `2955f79c79cdaae93055d677f80bca596819a96b47421be14a65200f1aa387b5` |
| `tests/operational-v2-freshness-binding-guard.test.mjs` | `9203f082ecac7d8a7d541a3cbe25f2430a3e4c0c4b971b8fe99305238ba1934b` |
| `tests/operational-v2-inspected-dynamo-authority.test.mjs` | `531e8d5b41f94976ec049a1e579eac1e41e9f2cd921447e5d198e62ac2d56928` |
| `tests/operational-authority-handover-finalization-v2.test.mjs` | `e1afd7d1ccfc869b6dd54e25420da7e4dcc56c62e395a56439ba4bad3e18faca` |
| `tests/operational-v2-mediator-host-bootstrap.test.mjs` | `689d79b48692ea4471f8d1117f16386cfbd0db576589b2f00924e08f77d51ad8` |
| `tests/helpers/operational-v2-authority-fixture.mjs` | `346b2319bf10a3d6c1c2bf874b71a4458f68295b86e2c4d4c9848ce7b441a666` |
