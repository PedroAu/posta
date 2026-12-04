# Story 1.2.2 — revisão arquitetural do segundo diagnóstico AC2

**Base:** `b2ee065` em worktree isolada; cotejo com ADR-019 e recorte arquitetural `ad95c59`. **Parecer:** GO somente para integração local da fixture. AC2 permanece parcial; AC9, tick produtivo e envio permanecem bloqueados.

## Fronteiras verificadas

- O diff toca `tests/bench`, `tests/schedule_separated_socket_test.py`, Story e handoff. `git diff fca3d7a..b2ee065 -- server packages src bin scripts` é vazio. O loader atua apenas nos bytes carregados pelo processo de teste, confere SHA-256 integral dos dois módulos produtivos e exige ocorrência única de cada trecho substituído. Os hashes pinados conferem com os arquivos em `b2ee065`; o teste de drift faz o loader recusar outra fonte.
- As inserções do loader não acrescentam `await`, não movem `BEGIN`/`ROLLBACK`, não transportam receipt, prova, scope ou transação entre esperas e não alteram o protocolo ou o limite FD7. A marca `observeHead` circunda a espera que já existia após o rollback inicial; o passo seguinte reabre transação e confere head. O registro do traço é síncrono, em array de fixture; envio do array ao driver ocorre no shutdown.
- `step-prepare` usa `incremental.step`, que distingue `initial`, `batch` e `publish` dos demais passos de `schedule-stage`. `step-execute-inclusive` mede a execução completa; `selection-read`, `readset-roots`, `readset-catalog`, `readset-materialization` e `observeHead` são marcas separadas. Os custos inclusivos e internos não são aditivos. `observedHead` continua observação, não instante do commit.
- O callback FD7 deixou de ignorar falhas: erro síncrono ou assíncrono de IPC fica sticky, o estado é emitido após flush limitado e o driver termina com `diagnosticValid:false`/exit 1. O negativo injetado conserva os commits sintéticos, perde um evento esperado e não reenvia o frame. O oráculo QA rejeita evento ausente e campo `token`.

## Contraprovas

- Docker `node:22.23.5-bookworm`, `--network none`, 64 PIDs, 2 GiB, worktree e dependências montadas somente leitura: `python3 -m unittest tests.schedule_separated_socket_test -v` → **3/3 PASS** (fonte divergente, caso positivo de 3 contatos e falha de callback).
- `python3 tests/bench/qa-check-fd7-diagnostic.py /private/tmp/posta-122-ac2-129-20261204.json` → **PASS**. SHA-256 do artefato `c6775a7c7b0e8a1098dee045f2b83f250e246f6bfcbfb4cdef74c9f030896d86`, igual ao handoff. Contém 80 eventos FD7, 20 sequências completas, 78 marcas internas e pares de preparo/execução para `initial`, `batch` e `publish`. Esse artefato de 129 foi produzido pelo autor antes da adição do pin integral; o teste positivo foi reproduzido por esta revisão após o pin. Não repeti a rodada longa de 129.
- `git diff --check fca3d7a..b2ee065` passou. Os gates gerais do autor estão no handoff e não foram repetidos nesta revisão documental.

## Limites para a próxima revisão

O estado `diagnosticValid` do driver registra flush/erro dos dois emissores; a completude de 80 eventos e a lista exata de campos são verificadas pelo checker do teste. Qualquer novo artefato deve passar pelos dois gates antes de ser citado como diagnóstico válido. A medição ainda não atribui observação pós-commit a cada passo nem custo exclusivo de todas as provas; falha antes do retorno de uma fase pode deixá-la sem marca. Não há negativos de fence, FD6, root, sessão, resposta perdida e elegibilidade entre lotes neste incremento. `404`/`503` dos ingressos ausentes não provam durabilidade; os tempos instrumentados não são baseline de AC9.

**File List desta revisão:** `docs/qa/story-1-2-2-ac2-phase-architecture-review-20261204.md`.
