# Integração local — coletor estrutural V5

**Data:** 04/12/2026. **Branch:** `codex/posta-final-local-integration-20261203`. **Head de verificação:** `c24165d`. Integração em ordem dos commits de desenvolvimento e QA `b9d67a4`, `23e7fbc`, `6453b05`, `8cf053c` e `c24165d`, todos locais. A worktree de integração permaneceu limpa após os gates. Nenhum push, AWS, deploy ou envio foi executado neste recorte.

## Resultado

O coletor em `tests/linux/spool_v5_structural_collector.py` e os testes de autor/QA são **diagnósticos e não selecionados**. O QA primeiro bloqueou a ausência de recusa quando `ino:` era retirado do `fdinfo` de eventpoll; a correção passou na contraprova independente. A classe de testes QA recebeu guarda Linux para não tentar ler `/proc` no macOS. O [parecer de resolução](story-0-2-1-v5-structural-collector-qa-resolution-20261204.md) dá GO somente à integração local.

| Gate na integração | Resultado | Log SHA-256 |
| --- | --- | --- |
| Python Linux focal: coletor, QA, wire V5, peer e inventário | 42 testes; 41 PASS, um skip, zero falhas | `f681112306b93da622205a622e99965cbf3483496ae3a78adebc33c1b5f86d5d` |
| Python macOS focal: coletor e QA | Seis skips, zero erros | `a5396b5b6e71b3d98ca594ee60d50d5d46b0eb281b3007123ec40d998121737e` |
| `npm run lint` | PASS | `66a6425fc8ff8b5680e8e8d02eab9e8221cec5b4c182e12593e59531e6e2aa32` |
| `npm run typecheck` | PASS | `809ef3abe4a6d21938a073d6e19ae7a489347937b99131a3ee1ed12ce36dadb5` |
| `npm run build` | PASS | `f563f7f839c048b923dbe098c866a0ab966f1def608c49b209a51e946025c8bb` |
| `npm test` | 2.351 testes; 2.205 PASS, 146 skips, zero falhas | `c9c145ea1d902641dee934d52e6a54cc2b6fc639a1e6f5ee5ef6622e03747ebb` |
| `npm run test:python` no macOS, após correção QA | 878 testes; 125 skips, **um erro** de empacotamento; gate **falho** | `2c35cae81c7b8e3696510af055a1671283e78d097b83e932a784728d56668dff` |

Logs locais descartáveis, respectivamente: `/tmp/posta-final-v5-collector-focused-20261204.log`, `...-macos-focused-20261204.log`, `...-lint-20261204.log`, `...-typecheck-20261204.log`, `...-build-20261204.log`, `...-npm-20261204.log` e `...-python-final-20261204.log`, todos com prefixo `posta-final-v5-collector`. `git diff --check` passou.

O erro Python restante é `test_actual_coordinator_entry_bundles_under_unchanged_restricted_policy`, em `_strict_source_policy`/`FORBIDDEN_IDENTIFIERS`. O mesmo erro foi reproduzido no commit base exato `2387a10` durante a revisão do autor, conforme o [relatório do recorte](story-0-2-1-v5-structural-collector-slice-20261204.md). Isso delimita a regressão deste coletor; **não** aprova a suíte Python geral nem diagnostica a causa do empacotamento.

## Fronteira operacional

A fixture observada usa seis processos Python sintéticos e não executa a release Node + quatro helpers. Não prova handoff do par original, probes pós-exec, seleção de policy, `mode(runtime)` positivo, população exata da unit, recovery/teardown ou ausência temporal de FD extra. Story 0.2.1 segue `InProgress` local, AC1–6 abertos; Story 0.2 mãe segue `Draft/NO-GO`. Grant, ingresso 2xx, ACK, `DeleteMessage`, agendamento produtivo e envio real continuam bloqueados.

### File List

- `docs/qa/local-integration-v5-structural-collector-20261204.md`
- `docs/stories/0.2.1.story.md`
