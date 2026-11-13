# Story 0.3 — prova sintética com namespaces por caso

**Data:** 2026-11-03  
**Estado:** evidência de desenvolvimento; gate arquitetural e QA independentes pendentes.

## Execução

`node scripts/verify-spool-fixture-isolation.mjs` criou imagem local sem rede usando contexto tar contendo somente os quatro arquivos de teste enumerados no script. Imagem final: `sha256:402d4643c12993b051f8a1d9c734fb4d3cf99b7033b23e4c582d72f948f44bfe`.

**Resultado: 16/16 pares PASS, exit 0.** Para cada um dos 16 casos, duas instâncias de contêineres estiveram ativas simultaneamente, cada uma com `--network none`, raiz read-only, capacidades removidas, `no-new-privileges`, limite de processos e tmpfs `/tmp` próprio, sem bind mount do projeto, dados, credenciais ou socket Docker. Cada instância recebeu um marcador aleatório distinto e executou somente um caso selecionado; a seleção exige exatamente um teste aprovado por instância. O coordenador aguardou ambas registrarem o marcador antes de liberá-las.

Cada canário verificou que o marcador da outra execução não era visível, tentou alterá-lo com abertura `r+` e exigiu `ENOENT`, e verificou que seu próprio marcador permanecia intacto. Também conferiu ausência de interface externa/rota, workspace, `/Users`, segredos e socket Docker, raiz não gravável e ausência de processos inesperados no namespace antes do filho de teste. O filho de teste controlado terminou antes do fechamento de cada contêiner.

As provas de hardlink e isolamento entre instalações **intencionalmente criam duas ou mais fixtures no mesmo processo e namespace controlado** para reproduzir e recusar o alias; elas são uma exceção explícita, não uma demonstração de que uma fixture hostil no mesmo namespace não alcança outra. A recusa do hardlink é testada juntamente com a preservação do spool de origem. Os testes de falhas entre commits e reabertura foram executados nos namespaces isolados.

Uma primeira tentativa com dois pares concorrentes terminou **exit 1**, por `container readiness timeout` em um par; os demais quinze pares passaram. Após ampliar o limite de prontidão de 30 para 120 segundos, a execução completa acima foi repetida nos bytes finais e retornou exit 0. A ampliação do limite não foi apresentada como correção funcional.

Nos mesmos bytes finais, `npm run lint`, `npm run typecheck`, `npm test` e `npm run build` passaram sequencialmente, todos exit 0. A saída de `npm test` foi truncada na captura; não se afirma contagem específica. CodeRabbit está desabilitado no `core-config.yaml`; o gate independente deve revisar manualmente.

## Hashes finais

| Arquivo | SHA-256 |
| --- | --- |
| `scripts/verify-spool-fixture-isolation.mjs` | `4ecbf5f4c99f1a3a708cdbd9bd81def591a7bece2b456e8bd087ef9cd3fbe7d4` |
| `tests/helpers/spool-isolation-canary.mjs` | `3464474dede43662cdfd878cb646f60c96c3ec5e321c1d06456d6e78cf637e7a` |
| `tests/helpers/synthetic-intake-spool.mjs` | `38c018f8c57a3563b75cd92a6af1e9711269675fd0c7693e8a71aed2b6b40aa6` |
| `tests/synthetic-intake-spool.test.mjs` | `57c7ee4cd294d0ce98483ad7dc42095594b29f191a57cd03f3dc1d0a86e156e7` |
| `tests/fixtures/spool-isolation.Dockerfile` | `b7dc607de293a849923294e90871932ad1802061036e543ed69ddedb01dc71b4` |

## Limites e decisões

Os contêineres e tmpfs isolam execuções de teste, não são uma defesa contra código hostil no mesmo processo de teste, administrador do host ou daemon Docker. Host, daemon, imagem e código do teste são pressupostos confiáveis. As inspeções por caminho não demonstram o inode de descritor interno do SQLite nem eliminam toda corrida TOCTOU.

No harness sintético, uma identidade SNS em conflito fica bloqueada para duplicata e replay, inclusive após reabertura. Outra identidade pode seguir, enquanto `clean()` fica falso; isso é uma interpretação de teste sujeita à revisão de PO/arquitetura, não política ou ACK HTTP aprovado para a 0.2.

Não houve receptor, envio, provedor, produção, banco operacional ou deploy. O resultado não prova durabilidade após perda de host, fencing operacional, privacidade operacional, retenção, RPO/RTO ou cutover. Não confundir reabertura e falhas injetadas com crash físico.
