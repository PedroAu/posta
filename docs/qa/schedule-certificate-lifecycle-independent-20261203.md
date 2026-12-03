# QA independente — ciclo do certificado V2 — 2026-12-03

## Resultado

**4/4 testes próprios PASS em Node 22.23.5/Linux**, zero skips/falhas, 49,56s. Biome PASS. Nenhum defeito funcional confirmado no recorte. O aceite limita-se ao ciclo sintético e aos bytes do manifesto; não estabelece AC9, prontidão de envio ou ingresso produtivo.

## Snapshot e revisão

Os onze arquivos do manifesto `schedule-certificate-lifecycle-independent-20261203-hashes.json` foram capturados antes e depois da rodada e permaneceram iguais. Fontes comuns também coincidem com o snapshot QA 0016 anterior. O manifesto histórico do implementador antecede 0016: catálogo, domínio, staging e modelo de batch mudaram, conforme registrado em `schedule-stage0016-independent-20261203.md`; os hashes históricos não substituem este snapshot.

A seleção privada admite somente compact-start/page/activate e certify/recertify/revalidate. O tipo schedule-stage, sozinho, não emite autorização. Certify permite apenas o INSERT fixo; recertify apenas o UPDATE de rodada/raízes/target; revalidate apenas o UPDATE de progresso. Initial, batch, publish e operações não selecionadas conservam o fluxo integral.

A prova é vinculada ao contexto, gateway, decisão original, scope, operação, step e head. O gateway resolve novamente esses vínculos nas transições de fase. A primeira prova é consumida antes da reserva; a segunda é construída depois de reserve/observe e exige o mesmo head anterior. Cada consulta passa pelo fence e pelo token privado de read batch. A conclusão exige execução do handler, efeitos previstos e raiz atual, e é consumida antes de journal/commit; o resultado confirmado também é vinculado ao contexto/decisão/scope e consumido uma vez. Provas internas não foram expostas por fixtures novas.

O schema fixo dos objetos de certificado é comparado ao catálogo compilado 0013, permanecendo igual nesses objetos após 0016. Essa garantia é combinada à pinagem geral de schema e à exclusão física já exigida pelo executor; não se declara um authorizer SQLite nativo. A revisão não tenta manipular ledger/captura.

## Evidências próprias

Arquivo `tests/qa-schedule-certificate-lifecycle-v2.test.mjs`:

1. **Recertify:** ciclo privado V3 com supervisor e autoridade sintéticos, após alteração legítima de consentimento de outro propósito. Observação somente de SELECTs físicos prova leitura de certificado antes da reserva e novamente depois, antes da confirmação. Zero chamadas de integrity_check nesse passo. Confirmação incerta fecha o contexto antigo; nova tentativa nele não reserva. Recovery-only reconcilia a mesma operação, sem reserva extra, e nova sessão revalida e publica uma única vez.
2. **Revalidate:** mesma contraprova no passo de revalidação. Ao final, rodada 1, um certificado ativo com contagem 1, um marker, um job visível e exatamente onze reservas/entradas de journal. Publish realiza ao menos quatro auditorias integrais observadas; portanto não foi acidentalmente promovido ao caminho parcial.
3. **Revogação durante segunda prova:** encerra-se a sessão do supervisor no SELECT do certificado após reserva. A operação falha e o contexto antigo não aceita retry. O certificado continua na rodada 0, journal local continua com oito entradas e nenhum job se torna visível. A reserva remota fica incerta; o teste não a declara cancelada nem resolvida.
4. **Certify e rollback:** uma decisão original de certificação de stage legado é executada em transação normal e depois revertida. Nenhum certificado persiste; a decisão permanece consumida e não pode ser inspecionada/reaplicada. Uma decisão nova percorre certify/revalidate/publish com exatamente um certificado. Este teste exercita a decisão de domínio e gateway; a repetição física antes/depois da reserva foi medida especificamente nos dois testes operacionais acima.

Comando: `docker run --rm --network none --pids-limit 32 -v /Users/pedroaugusto/Documents/Pedro/Emails:/workspace:ro -w /workspace node:22.23.5-bookworm node --test --test-concurrency=1 tests/qa-schedule-certificate-lifecycle-v2.test.mjs`.

Log: `/tmp/posta-qa-certificate-lifecycle-v2.log`. Nenhum processo QA continua executando. Não se repetiu suíte geral; os 15+22 testes registrados pelo implementador e outros testes de integração são evidências separadas, não somadas a esta execução.

## Limites e File List

O snapshot QA 0016 contém a prova independente do certificado previsto versus linha gravada e rebuild integral, além de quota/null/ausência/status. Esta rodada acrescenta comportamento real do executor em ambiente sintético, não autenticação AWS, systemd sob carga ou envio. Não houve benchmark novo e **AC9 permanece pendente**. Controles operacionais FD7 e prontidão produtiva não são aprovados por estes testes. A ação anteriormente bloqueada pela revisão automática não foi repetida, adaptada ou contornada.

- `tests/qa-schedule-certificate-lifecycle-v2.test.mjs`
- `docs/qa/schedule-certificate-lifecycle-independent-20261203.md`
- `docs/qa/schedule-certificate-lifecycle-independent-20261203-hashes.json`
