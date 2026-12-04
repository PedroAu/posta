# Revisão de dados independente — Story 1.2.2, segundo diagnóstico AC2

**Base:** commit de desenvolvimento `b2ee065`, worktree isolada. **Parecer @data-engineer:** favorável à integração **somente local do diagnóstico parcial**, condicionada ao oráculo QA independente que recuse marcas de fase ausentes ou `headSource` incoerente. AC2 completo, AC4–6, AC9, scheduler produtivo e envio continuam bloqueados. O código operacional e o protocolo FD7 não mudaram neste commit.

## Fronteira das transações e leituras

O loader de fixture verifica SHA-256 integral dos dois módulos operacionais (`a592f18a…` e `b7463379…`) e ocorrência única de cada trecho substituído. O diff em `server/`, `packages/`, `src/` e `scripts/` é vazio. As marcas injetadas executam somente `performance.now()` e `array.push()` síncronos; o array é enviado por IPC após o loop da fixture. O loader não acrescenta `await`, não move `BEGIN`/`ROLLBACK` e não altera prova ou fence. No fluxo examinado, a chamada remota `observeHead` vem após o primeiro `ROLLBACK`; a seleção e captura posteriores ocorrem sob nova transação. Isso verifica a posição das marcas, mas não é uma prova operacional independente da autoridade do executor.

`step-prepare` mede `prepareScheduleMaterializationV2(...)` com o `incremental.step` devolvido, sem inferir `initial`/`batch`/`publish` de `operationKind`. `readset-roots` e `readset-catalog` envolvem as chamadas síncronas do gateway; `readset-materialization` envolve o leitor autenticado de materialização. `step-execute-inclusive` mede toda a espera/execução de `executeMainOperation`, então sua duração inclui subfases e não deve ser somada às demais. O `observedHead` de `step-execute-inclusive` é lido **depois** do retorno; não informa o instante do commit.

## Contraprova e contadores

Reproduzi `python3 tests/bench/run-schedule-separated.py --reviewed-identity-0018 3` em `node:22.23.5-bookworm`, Docker sem rede, 64 PIDs, 2 GiB, worktree e dependências somente leitura. `tests/bench/qa-check-fd7-diagnostic.py` passou. O JSON local `/private/tmp/posta-122-ac2-data-review-3.json` tem SHA-256 `b32e27a35601de04d869c65f2e36ea9a52b940ea2016dc1b3eedcb83d0e93451`; `completed:true`, `diagnosticValid:true`, `externalMessagesSent:0`, `ac9Accepted:false`, 80 eventos FD7, 20 sequências, 5 commits de agenda e 4 outros.

| Contatos | Origem do artefato | Marcas | Seleção / observeHead / roots / catálogo | Leituras da materialização | Pares preparo/execução |
| ---: | --- | ---: | --- | ---: | ---: |
| 3 | reprodução independente no commit final | 62 | 8 / 8 / 8 / 8 | 20 | 5 |
| 129 | artefato do autor, anterior ao pin hash | 78 | 9 / 9 / 9 / 9 | 28 | 7 |

O artefato de 129 contatos (`c6775a7c7b0e8a1098dee045f2b83f250e246f6bfcbfb4cdef74c9f030896d86`) passou no checker do autor. Seus 7 pares representam `compact-start` (1), `compact-page` (2), `compact-activate` (1), `initial` (1), `batch` (1) e `publish` (1); cada par tem um digest de operação igual nas duas marcas. Em 3 contatos há 5 pares, sem `batch`. A reprodução pós-pin de 129 contatos fica para o QA independente.

## Lacunas de evidência

- As 20/28 marcas `readset-materialization` têm `observedHead:null`, sem digest de operação. Elas medem custo agregado do leitor, mas ainda não ligam cada leitura a head/step confirmado ou pendente. `readset-roots` e catálogo usam head da transação; a espera `observeHead` guarda o head **pré** observação. Nenhum deles é timestamp de commit.
- `diagnosticValid:true` significa que callbacks/IPC reportaram estado íntegro. A completude dos 80 eventos e dos pares depende de executar o checker em **cada** artefato; o booleano isolado não prova isso.
- O checker do autor não garante completude das marcas internas: numa contraprova própria, removi todas as `selection-read` do JSON de 3 contatos e ele ainda retornou PASS. Troquei `headSource` de uma `step-execute-inclusive` por `bogus` e também retornou PASS. O QA independente prepara oráculo separado de contagem, campos e vínculo; sem ele, esta recomendação de integração fica suspensa.
- `metrics.commits` conta operações confirmadas na fixture. O JSON não contém contagem de jobs staged/visíveis nem de marker, e esta revisão não testou revalidação entre lotes, elegibilidade no publish, idempotência, resposta perdida ou invisibilidade pré-publicação.
- A fixture usa autoridade e transporte sintéticos, não prova frescor, clock/FD8, SES ou ingressos reais. Descadastro 404 e webhook 503 permanecem `implemented:false`; os tempos instrumentados não constituem baseline de AC9.

**Gates desta revisão:** hash das duas fontes pinadas conferido; checker 3 e checker do artefato 129 PASS; duas mutações adversariais demonstraram falso PASS do checker para fases internas; `git diff b2ee065^ b2ee065 -- server packages src scripts` vazio; `git diff --check b2ee065^ b2ee065` PASS. Não repeti lint/typecheck/build/suítes gerais do autor, pois este parecer não muda código e a reprodução focada cobre a fronteira de dados examinada.

## File List

- `docs/qa/story-1-2-2-ac2-phase-data-review-20261204.md` — parecer independente e limites dos contadores/readsets.
