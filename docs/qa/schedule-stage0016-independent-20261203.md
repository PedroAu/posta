# QA independente — estágio 0016 e certificado de leitura — 2026-12-03

## Resultado

Nenhum defeito funcional confirmado no recorte revisado. Três testes próprios passaram em Node 22.23.5/Linux, com zero falhas ou skips; Biome do arquivo novo passou. Isso não promove a publicação operacional, o worker, os controles FD7 nem o AC9. A execução continua sintética e stage/publish mantêm auditoria integral.

## Snapshot

Manifesto próprio: `schedule-stage0016-independent-20261203-hashes.json`. O relatório anterior `schedule-certificate-readset-v2-20261203.md` declara corretamente que antecede 0016: sete dos onze hashes daquele marco ainda coincidem; catálogo readset, materialização, staging e modelo de batch mudaram na integração. Não se reaproveita o manifesto anterior como hash final.

- Schema 0016: `8b6a2b00d87ca096d15245f182eb89b8c896b5615a1b18c378d16a9eabbd0d68`.
- Domínio de materialização: `436a6a0c4d84f96fc2dd010671705e747f698374d2f2a2fd306b2f91c438f85d`.

O desenvolvimento confirmou congelamento durante a rodada. Os arquivos de produção não foram editados por QA.

## Revisão do contrato

A entidade editorial permanece intacta. A leitura comum aplica o sidecar apenas quando seu vínculo a staging e materialização publicada está presente. Ausência de um campo de override conserva o legado; null explícito é conservado. Sem sidecar, a leitura anterior permanece. O SQL do worker usa status efetivo e não volta ao draft editorial quando existe sidecar sem vínculo válido. A visão de jobs continua exigindo materialização publicada.

Os acessos centrais observados são `server/db.mjs` (list/get/save), aprovação, store operacional de agenda e seleção SQL do worker em `app-core.mjs`. O guard de intenção 0016 impede que o draft editorial autorize nova intenção após publicação. Este inventário de código não substitui testes funcionais de todos os endpoints administrativos: controles produtivos via FD7 continuam pendentes conforme desenvolvimento.

O scope transitório de estágio contém identidade, fase, raízes, validação ativa e nonce; ausência é consultada pelo índice autenticado e a auditoria integral recusa scope persistido. As branches compactas dos guards de header/membership coexistem com os predicados legados. O batch acrescenta INSERT/DELETE do scope ao modelo de efeitos; permanece com auditoria integral. Nenhum objeto externo cria a capability privada do executor.

Certify/recertify/revalidate reutilizam o caminho privado de prova e conclusão do executor, com readset antes e após reserva. A leitura verifica intenção/auditoria, tenant/ator, aprovação e raízes, header, certificado e cardinalidade global, contadores, quota e janela. Revalidação verifica membros completos e vínculos de job/consentimento/aprovação; apenas contador autenticado não basta. O modelo do certificado prevê precisamente a linha nova e a linha anterior quando aplicável. A nova prova funcional abaixo verifica seu resultado contra a linha física e o rebuild independente, sem acessar ledger de captura.

## Testes próprios

`tests/qa-campaign-runtime-status.test.mjs`:

1. Campanha sem sidecar conserva o objeto legado. Após publicação, campo ausente continua ausente, null é preservado, pauseReason legado permanece sem override e null explícito o substitui. Pause/resume muda a seleção do worker sem regravar a entidade; cancelamento retira jobs da quota, mantém histórico e impede retorno a queued. Auditoria dos contadores concorda.
2. Quota reduzida após estágio recusa publicação, mantém jobs invisíveis e ambos os scopes vazios. Ao restabelecer exatamente a quota necessária, uma única publicação torna os dois jobs visíveis/contabilizados.
3. Drift legítimo em outro tenant invalida conservadoramente a raiz compartilhada. Após validação compacta, recertify e revalidate coincidem byte a byte com a linha de certificado prevista, inclusive rodada, zero/null iniciais, total e cursor final. A raiz incremental coincide com reconstrução integral em cada commit; os jobs permanecem privados até publicação.

Comando: `docker run --rm --network none --pids-limit 32 -v /Users/pedroaugusto/Documents/Pedro/Emails:/workspace:ro -w /workspace node:22.23.5-bookworm node --test --test-concurrency=1 tests/qa-campaign-runtime-status.test.mjs`.

Log `/tmp/posta-qa-runtime-status-0016.log`: **3/3 PASS**, 6,33s, zero skips. Biome: **PASS**. Nenhum processo QA permanece ativo.

## Evidência complementar e limites

Conferido o término do log do desenvolvimento `/tmp/posta-runtime-status-directed-final.log`: **16/16 PASS**, 58,68s, zero skips. Evidência separada, não uma execução de 19 testes. Inclui migration/rollback de DDL, preservação de dados, lote 129, leitura WAL independente durante commit/rollback e publicação com confirmação perdida seguida de recovery sem novo marker/reserva. O conteúdo dos testes de WAL e recovery foi revisado; não se repetiram cenários idênticos nesta rodada.

Os testes não acessam AWS, não enviam mensagens, não promovem uma migration operacional e não medem supervisão real sob carga. Nenhum benchmark foi repetido e não há nova alegação de latência, independência do tamanho da audiência ou aceite do AC9. A suíte geral e gates globais pertencem à rodada coordenada após convergência, não são afirmados como executados por este QA. Nenhuma ação anteriormente bloqueada pela revisão automática foi repetida, adaptada ou contornada.

## File List

- `tests/qa-campaign-runtime-status.test.mjs`
- `docs/qa/schedule-stage0016-independent-20261203.md`
- `docs/qa/schedule-stage0016-independent-20261203-hashes.json`
