# Story 0.3 — gate arquitetural do isolamento por caso

- **Data:** 2026-11-03
- **Revisor:** @architect, independente do implementador
- **Estado observado:** `InReview`
- **Veredito:** **CONCERNS — evidência sintética suficiente sob a fronteira declarada; conciliar a redação de AC1 com o PO antes da conclusão formal**
- **Escopo:** exclusivamente harness de teste. Não aprova receptor, ACK HTTP, implantação ou operação da Story 0.2.

## Resultado

O rework fecha a reprodução anterior de hardlink na interface do harness, restringe a abertura a capacidades criadas no processo, não entrega conexões SQLite na interface ordinária e bloqueia aceitação e replay da identidade com conflito. O gate por caso documenta 16 pares de contêineres com tmpfs distinto, isolamento de rede, raiz read-only, imagem e hashes. O relatório registra que a primeira execução teve um timeout e que a execução após a mudança de prazo terminou em 16/16; não reinterpreta a falha como PASS.

O isolamento demonstrado é **entre execuções por caso**, com o host, daemon e código de teste confiáveis. Os testes intencionalmente adversariais de hardlink e de instalações mantêm várias fixtures no mesmo processo: isso é apropriado para reproduzir alias, mas não prova isolamento entre fixtures no mesmo namespace nem ausência geral de TOCTOU. Essa limitação não impede, por si só, a prova sintética delimitada da story: AC1 exige diretório temporário exclusivo por teste, não um sandbox para código hostil com o mesmo UID. A garantia operacional para 0.2 permanece aberta.

Há uma diferença de contrato que deve ser reconciliada: AC1 diz que o helper “exige caminho explícito dos dois bancos de fixture”; o rework recebe uma **capacidade de fixture** e deriva dela os dois caminhos exclusivos, sem aceitar caminhos externos arbitrários. A mudança é mais restritiva para o escopo sintético, mas não é o contrato literal descrito. Cabe ao PO confirmar formalmente essa equivalência ou ajustar a redação; não trato como implementação literal do parâmetro de caminhos.

## Verificação independente

- Os SHA-256 dos cinco arquivos executáveis/testes correspondem exatamente à [evidência de execução por caso](story-0.3-per-fixture-gate-20261103.md).
- Reexecutei `node --test tests/synthetic-intake-spool.test.mjs`: **16/16 PASS**, zero skips, exit 0, em fixtures temporárias.
- Inspecionei a imagem local `sha256:402d4643c12993b051f8a1d9c734fb4d3cf99b7033b23e4c582d72f948f44bfe` (`linux/arm64`) e executei-a uma vez, sem rede, com raiz read-only, sem capacidades e tmpfs próprio: canários e **16/16 testes PASS**, exit 0. Esta repetição não executa novamente a série dos 16 pares; o resultado dessa série é evidência do desenvolvedor, com hashes verificados.
- A implementação de `record` registra conflito sem substituir a intenção; conflito pendente bloqueia nova aceitação e `replay` da mesma identidade, inclusive após reabertura. Outra identidade pode prosseguir, mas `clean()` permanece falso até resolver o conflito. Aceito essa semântica **somente para a prova sintética**: atende ao bloqueio da identidade e não declara o conjunto limpo; não estabelece política de produção/ACK para a 0.2.
- Os testes exercitam o vetor independente HMAC, distinção de tópicos, falhas antes/depois de commits em bancos separados, reinício, divergência de digest, isolamento de instalações/organizações, ausência de token/chave/payload sintéticos nos locais verificados e integridade SQLite. Os testes de substituição verificam substituições observáveis; não provam toda intercalação concorrente.
- A evidência do desenvolvedor registra lint, typecheck, `npm test` e build exit 0 nos bytes finais; não repeti os quatro comandos nem invento uma contagem a partir de saída truncada. CodeRabbit está desabilitado; revisão manual aplicada.

## Rastreabilidade resumida

| Critério | Parecer | Evidência e limite |
| --- | --- | --- |
| AC1 | CONCERNS | Fixture temporária exclusiva e arquivos separados; API via capacidade em vez de dois caminhos explícitos. Contêiner por caso, exceções multifíxture controladas, sem garantia hostil no mesmo namespace. |
| AC2 | PASS | Identidade/versão, constraints, reabertura e integridade verificadas nos testes sintéticos. |
| AC3 | PASS | Par SNS exato e digest, duplicata e conflito bloqueante cobertos; sem afirmar semântica HTTP. |
| AC4 | PASS | Frame u32 big-endian e HMAC com vetor fixo; token e chave não persistidos nos arquivos testados. |
| AC5 | PASS | Falhas antes/depois dos commits e repetição após reabertura, sem atomicidade multi-WAL presumida. |
| AC6 | PASS | Pendência/conflito/quarentena mantêm `clean=false`; conflito da identidade impede replay e nova aceitação. |
| AC7 | PASS | Casos de instalações, organizações, integridade e logs sintéticos verificados; quatro gates relatados em evidência dos bytes finais. |
| AC8 | PASS | A evidência registra comandos, hashes e limites; nenhuma conclusão operacional é derivada. |

## Proveniência

| Arquivo | SHA-256 |
| --- | --- |
| `scripts/verify-spool-fixture-isolation.mjs` | `4ecbf5f4c99f1a3a708cdbd9bd81def591a7bece2b456e8bd087ef9cd3fbe7d4` |
| `tests/helpers/spool-isolation-canary.mjs` | `3464474dede43662cdfd878cb646f60c96c3ec5e321c1d06456d6e78cf637e7a` |
| `tests/helpers/synthetic-intake-spool.mjs` | `38c018f8c57a3563b75cd92a6af1e9711269675fd0c7693e8a71aed2b6b40aa6` |
| `tests/synthetic-intake-spool.test.mjs` | `57c7ee4cd294d0ce98483ad7dc42095594b29f191a57cd03f3dc1d0a86e156e7` |
| `tests/fixtures/spool-isolation.Dockerfile` | `b7dc607de293a849923294e90871932ad1802061036e543ed69ddedb01dc71b4` |

## Handoff

1. **@po:** conciliar explicitamente o texto de caminhos de AC1 com a capacidade de fixture implementada; não retirar o requisito de isolamento nem ampliar a story para produção.
2. **@qa:** decidir o gate formal com base na reconciliação e nos bytes então vigentes. Não usar esta revisão arquitetural como aprovação de QA.
3. **0.2:** definir separadamente a política de conflitos, autenticação, retenção, persistência real, fencing e cutover; este teste não resolve essas decisões.

Nenhum código, story, banco operacional, ambiente, provedor, envio ou implantação foi alterado nesta revisão.
