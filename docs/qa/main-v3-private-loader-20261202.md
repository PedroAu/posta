# Carregamento privado main V3 — 02/12/2026

Story 1.2 continua Draft. Este recorte não libera scheduler de produção, envio nem AC9.

O carregador seleciona V3 somente pelo anchor autenticado pelo descritor FD5, vinculado ao inode main/FD4 e à chave protegida. Lê a fonte histórica em caminho fixo root-owned, sem seguir symlinks, exige ausência de WAL/SHM/journal, confere bytes/identidade física/manifests e recompõe o compromisso V1. Link e selo usam MACs de domínios separados; a declaração de handover possui marca privada e a gênese V2 é verificada criptograficamente. Respostas históricas permanecem evidências históricas.

A projeção read-only recompõe o conteúdo da fonte no domínio V2 e exige a raiz de gênese pinada. O destino é auditado contra a raiz CURRENT do journal V2 autenticado, permitindo reabrir após operações. O journal V1 não é reinterpretado. Chave e conexão históricas são encerradas após projeção; descritores e metadados permanecem na guarda de identidade. Gateway e banco só circulam dentro do contexto e do material privado do executor.

A consulta autenticada `observeFinalization` é exigida além de `observeHead`, fora de transação SQLite; o snapshot/journal é novamente validado depois da rede. O endpoint implementado pela infraestrutura consulta as partições fixas da geração por leitura transacional. O teste do loader usa transporte de autoridade sintético, com protocolo e client de produção, e não comprova estado AWS.

## Provas

- Linux Node 22.23.5, sem rede: **62/62 PASS**, incluindo positivo source V1 → materiais administrativos → private loader V3 → scope FD6 → consentimento → árvore/journal → reabertura na posição 1. Uma reserva, um audit e uma entrada journal; fonte preservada byte a byte. O fixture gera GENV2/HMAC e assinatura válidos com chaves sintéticas.
- Negativos: finalização viva incerta, chave da fonte trocada, MAC de selo alterado, raiz declarada de reconstrução alterada, drift de permissões depois da abertura e tentativa de interpretar snapshot V3 como anchor V2.
- Recuperação causal: commit local com confirmação retida → `observeFinalizationPrepared` exato → contexto apenas de recuperação → modo FD6 recovery → reconciliação sem repetir efeitos → reabertura confirmada. Sessão normal e reserva posterior distinta são recusadas; confirmação concorrente é reconhecida sem nova confirmação.
- Regressão main V1/V2 e fonte incluída no conjunto dirigido final de 62 testes.
- Suíte ampla: **1892 testes, 1862 PASS, 30 skips, zero falhas**. Os positivos Linux do loader são cobertos pelo ensaio dirigido separado; skips da suíte local não equivalem a aprovação.
- `npm run lint`: zero erros/avisos, seis informações preexistentes; `npm run typecheck`: PASS. Testes do packager: 19/19 PASS. Bundle real esbuild e política estática do packager passaram com os mesmos cinco builtins permitidos.

Logs locais: `/tmp/posta-main-v3-final-directed.log`, `/tmp/posta-main-v3-prepared.log`, `/tmp/posta-main-v3-final-full.log`, `/tmp/posta-main-v3-final-lint.log`, `/tmp/posta-main-v3-final-typecheck.log`, `/tmp/posta-main-v3-package.log`, `/tmp/posta-main-v3-final-bundle-policy.log`.

## Limites abertos

- Seleção V3, mounts/credenciais/pins adicionais e ensaio completo systemd ainda não aprovados. O publicador administrativo produz materiais preparados sem substituir o banco operacional nem promover a geração.
- Recuperação V3 implementada neste recorte cobre apenas a última operação LOCALMENTE COMMITADA, com cabeça confirmada ou PREPARED causal exato. Não é recuperação geral de reserva sem commit, cancelamento/barreira ou promoção automática. `UNCERTAIN`, ausência e divergências continuam fechados; a entrada normal encerra antes de FD7/FD8 quando recuperação é necessária.
- Gateway ainda mantém auditoria integral conservadora; joins/readsets completos, custos de publicação/cota e concorrência AC9 permanecem pendentes. O gate automático em produção continua fechado.
- A contraprova independente de captura que recebeu bloqueio automático não foi repetida ou contornada neste recorte. A presente prova funcional não substitui essa revisão.
