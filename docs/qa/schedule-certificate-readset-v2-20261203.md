# Certificação incremental e readset dos lotes — 2026-12-03

## Resultado e limite

Implementado o caminho de provas estritamente para `certify`, `recertify` e `revalidate`, reutilizando a decisão privada, a posse da conexão, o escopo FD6, o head autenticado, a repetição integral das provas após reserva/observação e a conclusão de uso único do executor compacto. `initial`, `batch` e `publish` continuam na auditoria integral. O resultado não declara AC9, prontidão operacional ou autorização de envio.

Este é um snapshot anterior à integração da migration 0016: desenvolvimento recebeu os arquivos de domínio/helper para adicionar o scope de staging e a publicação por sidecar após os testes abaixo. O manifesto `.sha256` registra os bytes deste marco, não os de alterações posteriores.

## Alterações verificadas

- Certificados: prova de presença/ausência global da PK, header de staging e relações usadas pelos guards; páginas completas de membros, contato, consentimento corrente, supressão ausente e ambos os vínculos do job durante revalidação. O esquema exato dos quatro objetos compactos e do certificado é verificado. As raízes de dependências permanecem vinculadas à raiz global autenticada.
- Executor: apenas o SQL fixo do passo selecionado pode rodar. Os deltas reais precisam ser exatamente o INSERT de certificação ou o par OLD/NEW de recertificação/revalidação, incluindo rodada, contagem, cursor, conteúdo e timestamps. O resultado não passa a afirmar auditoria global do snapshot.
- Lotes: IDs e tokens são gerados na decisão privada antes das provas de ausência e reutilizados após reserva. Novos índices provam unicidade global de staging/materialization, PK do certificado, token HMAC, chave campanha/contato/modo e ambos os vínculos do job. Os tokens não aparecem no índice em texto claro nem nos artefatos.
- Lotes ainda com auditoria integral: modelo puro prevê a sequência de captura e aritmética de contadores, incluindo escritas sem mudança da quota. A captura real é comparada ao modelo antes de terminar a mutação. Dois destinatários produzem 40 eventos, preservando quota e invisibilidade dos jobs preparados; reconstrução integral independente concorda com a raiz incremental.
- O guard legado de associação ainda consulta `campaign_revisions.payload`; portanto não se habilitou o caminho de prova parcial para batch. A integração 0016 deve incluir INSERT/DELETE do novo stage scope no modelo exato, ausência do singleton e recusa de scope persistido na auditoria inicial.

## Evidências

- Node 22.23.5, Linux em Docker, rede desativada: **15/15 PASS**, `/tmp/posta-certificate-final.log`. Inclui os testes novos, refresh compacto, executor operacional e QA compacto existente (reprova após reserva, rollback/replay e confirmação perdida).
- Node 22.23.5: **22/22 PASS**, `/tmp/posta-certificate-regressions.log`: índices, read batch, QA read batch/readset e materialização V2.
- Empacotamento: **19/19 PASS**, `/tmp/posta-certificate-package.log`.
- `npm run lint` e `npm run typecheck`: **PASS**, logs `/tmp/posta-certificate-lint.log` e `/tmp/posta-certificate-typecheck.log`. Lint informa seis observações preexistentes, sem erro.
- O teste operacional executa consentimento em escopo próprio, refaz validação compacta, recertifica, revalida, publica e reabre no head 11 com três jobs visíveis e rodada 1. Espiona somente as chamadas de auditoria: certificado/compacto não executam `integrity_check`; consentimento e publicação continuam executando a auditoria integral.
- O teste adicional de modelo verifica recusa de decisão fabricada, evento omitido/duplicado/trocado e reaplicação de decisão consumida. Não altera ledger nem substitui funções SQLite.

Nenhum benchmark novo foi executado: o workload normal sem drift não exerce a recertificação. Não se infere melhoria de latência da redução de auditorias; o benchmark controlado e o requisito AC9 continuam pendentes. A suíte `npm test` geral deve ser executada pelo coordenador após convergir a integração 0016, não foi declarada aprovada neste recorte. QA independente do novo certificado ainda pendente. Nenhum serviço externo, AWS ou envio foi acionado.

## File List

- `server/intake/readset-index-catalogue-v2.mjs`
- `server/intake/schedule-materialization-v2.mjs`
- `server/intake/main-checkpoint-v2-gateway.mjs`
- `server/campaign-schedule-staging.mjs`
- `server/intake/stage-batch-delta-v2.mjs`
- `server/intake/schedule-certificate-delta-v2.mjs`
- `server/intake/compact-write-schema-v2.mjs`
- `server/intake/async-commit-executor-engine.mjs`
- `server/intake/operational-main-coordinator-context-engine.mjs` (somente seleção privada do passo nesta fatia)
- `tests/stage-batch-readset-v2.test.mjs`
- `tests/schedule-certificate-fastpath-v2.test.mjs`
- `docs/qa/schedule-certificate-readset-v2-20261203.md`
- `docs/qa/schedule-certificate-readset-v2-20261203.sha256`

Correção documental correlata: `campaign_approvals` não possui payload monolítico. O payload grande fica em `campaign_revisions.payload`, além de `entities.data`. Erratas explícitas preservam números históricos em `scheduler-indexed-selection-20261202.md`, `compact-write-readset-contract-proposal-20261203.md` e `compact-write-fastpath-v2-20261203.md`; somente hashes dos relatórios foram atualizados nos manifestos históricos correspondentes.
