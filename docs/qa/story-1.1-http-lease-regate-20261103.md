# Story 1.1 — Revisão parcial dos leases HTTP

- **Data:** 2026-11-03
- **Escopo:** correção de abort HTTP e duração de handlers, em fixtures sintéticas.
- **Veredito:** **CONCERNS** para o escopo HTTP examinado; não é gate final nem aprova recuperação operacional.
- **Revisor:** @qa; revisão manual (CodeRabbit desabilitado no `core-config.yaml`).

## Resultados

O caso anterior de corpo incompleto abortado não deixou lease. Os parsers JSON, form e text agora rodam antes da admissão; quando a manutenção é ativada durante parsing, o handler posterior recebe 503. No caso SNS sintético, o fechamento do socket durante verificação assíncrona manteve o lease até a promise terminar.

Execução `node --test tests/maintenance-http-abort.test.mjs tests/maintenance-containment.test.mjs tests/forward-recovery-drill.test.mjs`: **10/10 PASS**. Adicionalmente, em rota sintética acrescida apenas ao processo de teste, uma operação `req.trackOperation` terminou a resposta antes de resolver sua promise; após `finish`, a ativação reportou `leases=1, drained=false`, e após a conclusão da promise reportou `leases=0, drained=true`. Esse teste usa o contrato do middleware diretamente, não demonstra que toda nova rota usará esse contrato.

A inspeção estática dos seis handlers declarados `async` em rotas HTTP encontrou todos sob `tracked`. Síncronos executam sem ceder o event loop durante a própria função; o worker é tratado por lease separado. Isso não comprova ausência de trabalho destacado sem `await` em alterações futuras.

## Riscos e lacunas

1. **Médio — cobertura depende de convenção.** Uma rota ou middleware futuro que execute trabalho assíncrono fora de `req.trackOperation`, ou dispare promise sem aguardá-la, pode terminar a resposta e liberar o lease enquanto o trabalho prossegue. O middleware de limitação de taxa existente é assíncrono; o teste atual não injeta atraso entre sua admissão e a passagem ao próximo handler. Recomenda-se teste de regressão que imponha atraso/cancelamento e um mecanismo obrigatório verificável para novos handlers, em vez de depender somente de documentação.
2. **Médio — parser antecede a contenção.** A manutenção é revalidada após parsing, mas um corpo lento pode consumir conexão/recursos antes de receber 503. Limites de tamanho existem; timeout e limite de conexões não foram demonstrados nesta revisão.
3. **Separado do achado de abort:** saída segura e reconciliação de lease órfão ainda não são operacionais; descadastro e SNS recebem 503 durante manutenção. Tratamento/reconciliação desses eventos precisa de evidência própria. A prova de worker em voo usa adaptador sintético, não provedor real.

## Proveniência e limites

- `server/app.mjs`: SHA-256 `e4f1ad4c99b84615d6f2db914d81c02e20102beb0d682e0851f41c9a388ad553`.
- `server/maintenance.mjs`: SHA-256 `133274a6e25c7de9bdbfae8a0aa3b233781dd37b20fef9c20d92109338455d7c`.
- `tests/maintenance-http-abort.test.mjs`: SHA-256 `a2ea21a1fbff8d05b9efd709029886bf24e35809e17d89fe61efea2427c9245f`.

Foram usados SQLite em memória, HTTP loopback e provedor sintético; nenhum banco operacional, ambiente publicado ou provedor externo foi consultado. Hashes e resultados são válidos somente para os bytes revisados. Não foi alterada a Story 1.1 nem emitido gate formal.
