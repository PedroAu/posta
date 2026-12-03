# Correção de budget de captura — Story 1.1.1

Data 2026-12-03. Base `217b8dd`. Worktree `/private/tmp/posta-witness-local-pilot-20261203`. Implementação @dev; re-QA solicitado, sem declaração de fechamento independente.

QA encontrou que `captureContinuityRecord` aceitava HEAD sintaticamente válido com 15.532.468 bytes. A limitação de 8 MiB estava apenas em `canonicalContinuityBytes`, que nem todo chamador da captura invocava. O recorte 1 ficou BLOCK apesar dos testes anteriores aprovados.

A captura agora executa o percurso canônico limitado **antes** dos validadores de registro. O percurso acumula tamanho UTF-8 de strings JSON escapadas, números, literais, chaves, separadores, colchetes/chaves e LF final. Interrompe assim que o orçamento se esgota, antes de construir a string JSON completa acima do limite. A serialização conserva sua checagem final defensiva. O algoritmo continua recusando getters, proxies, arrays esparsos e strings malformadas; não altera os bytes de documentos válidos.

Contraprova nova: HEAD com 32.768 materiais revogados, keyId e epochId de 128 caracteres, índices ordenados e tipos válidos. Captura direta, serialização e parser recusam; reduzir a mesma lista a 100 materiais preserva aceitação. Outro teste cobre limite exato de 8 MiB, um byte acima, UTF-8 multibyte, expansão de escapes, pontuação e LF. O vetor normativo de 868 bytes e sua assinatura permanecem iguais.

Validação sobre os bytes da correção, Node v26.14.0:

- 15 testes dos dois arquivos de continuidade: PASS.
- 27 testes dirigidos incluindo reserva/reconciliação/witness existentes: PASS, zero falhas/skips.
- `npm run lint`, `npm run typecheck`, `npm run build`: PASS separados. Lint conserva seis informações preexistentes.
- Suíte integral **não reexecutada neste ajuste**; a execução 2.130 PASS/94 skips pertence ao commit 217b8dd. Gate integral atualizado segue pendente antes de promoção final da implementação.

Hashes e comandos estão no [manifesto](continuity-pilot-budget-fix-20261203.json). Logs em `/private/tmp/posta-continuity-budget-{focused,regression,lint,typecheck,build}.log`. Nenhum código do recorte 2 foi misturado nesta correção: engine, adapter durável e ensaios de crash/restore permanecem pendentes. Sem main, push, AWS ou mudança dos gates operacionais.
