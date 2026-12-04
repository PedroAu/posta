# Integração local — contrato V5, oráculos V0 e continuidade 6a

Data: 04/12/2026. Branch `codex/posta-final-local-integration-20261203`, checkpoint `f7186c6`. Nenhuma chamada AWS, abertura do banco real, implantação, push, ACK, `DeleteMessage`, agendamento executável ou envio foi feita nesta integração.

## Recortes integrados

| Story | Artefatos e decisão | Limite |
| --- | --- | --- |
| [0.2.1](../stories/0.2.1.story.md) | [Contrato arquitetural do primeiro gate V5](../architecture/spool-v5-first-real-composition-gate-20261204.md) e [GO QA documental](story-0-2-1-v5-first-composition-qa-20261204.md) para implementar fixture fechada de cinco processos. No Docker com `--init`, wire/peer/inventário passou 32 testes e 1 skip; sem `--init`, o PID 1 da fixture acionou a recusa de `SO_PEERCRED`, sem relaxamento da guarda. | Não existe verificador/topologia V5 selecionado, `mode(runtime)` positivo ou release V5. AC1–6, grants e produção bloqueados. |
| [1.1.2](../stories/1.1.2.story.md) | [Manifesto de evidência sintética](story-1-1-2-v0-synthetic-evidence-manifest-20261204.json), oráculos de valores sem política e [GO QA restrito](story-1-1-2-v0-manifest-oracles-qa-review-20261204.md). Fonte da fixture, inventário e CSV estão pinados; `planSealed:false` e gates falsos. | P1 tem apenas diagnóstico limitado; nenhuma linha real foi mapeada. A filha permanece `Draft`; migração, baseline e elegibilidade da fonte bloqueados. |
| [1.1.1](../stories/1.1.1.story.md) | [Recorte 6a](continuity-pilot-slice6a-20261204.md) prova uma disputa do lock cooperativo por dois recuperadores novos após `SIGKILL`, confirmação única e `EXACT_REPLAY`; [QA deu GO apenas à integração local](story-1-1-1-slice6a-qa-review-20261204.md). @dev registrou `Ready → InProgress`. | O teste usa origem/ledger/witness sintéticos no mesmo host. AC3/6, custódia externa e operação real continuam abertos. |

[PO revalidou o lifecycle](posta-po-lifecycle-slice6a-v5-v0-20261204.md) sem promover as Stories mães ou os ACs operacionais. A Story 1.2.1 concluída localmente continua separada de AC9 e do scheduler real.

## Gates na árvore combinada

| Verificação | Resultado | SHA-256 do log local |
| --- | --- | --- |
| `node --test tests/legacy-v0-synthetic-harness.test.mjs tests/qa-legacy-v0-storage-bag-oracles.test.mjs tests/spool-key-continuity-composition.test.mjs` | 32/32 PASS | `8392dd96a586979beb1f1ab5f8809f2a7a15c34f6b53851d2cc307e5d35d51e2` |
| `npm run lint` | PASS, zero erros | `0e55756a43ac26abdb7e3f25d4aecd90b61e4f1adf7571c958c814529f6520c8` |
| `npm run typecheck` | PASS | `809ef3abe4a6d21938a073d6e19ae7a489347937b99131a3ee1ed12ce36dadb5` |
| `npm run build` | PASS | `b10bf9c65d011736c636a61d4e270822df368520b3732c5e4416099a717ec7b4` |
| `npm test` | 2.351 totais, 2.205 PASS, 146 skips, zero falhas | `dadfd907b6d855e6e49e64462499e6c1ec4f9c5c74e396c7a8a75678177c2a32` |

Logs: `/tmp/posta-final-v0-continuity-focused-20261204.log` e `/tmp/posta-final-three-slices-{lint,typecheck,build,test}-20261204.log`. Os comandos npm começaram depois dos commits de implementação V0 e 6a e antes dos pareceres QA/PO, que alteraram apenas documentação. Nenhum Python mudou nesses commits; as suítes Python focadas V5 do contrato constam dos pareceres próprios. `git diff --check` passou e a branch ficou limpa após a integração.

## Próximos gates

O ensaio V5 de cinco processos requer código e policy de FDs por fase revisados; o coletor estrutural `/proc` está sendo desenvolvido separadamente, sem seleção de runtime. A continuidade ainda requer a matriz completa e a fronteira Workerd/custódia; V0 requer linha/valor da fonte contida e decisão administrativa de baseline antes de um plano selado. O [pacote AWS pós-P1 somente leitura](post-p1-aws-readonly-preflight-package-20261204.md) permanece preparado, sem execução, aguardando autorização específica. Nenhum desses recortes habilita agenda ou envio real.

### File List

- `docs/qa/local-integration-v5-v0-continuity-20261204.md` — este registro de gates integrados.
- `docs/stories/0.2.1.story.md`, `docs/stories/1.1.1.story.md` e `docs/stories/1.1.2.story.md` — checklist/File Lists dos recortes.
- `docs/stories/README.md` e `docs/estado-do-projeto.md` — estados correntes revalidados por PO.
