# Story 1.1.1 — recorte 1: codecs e observação candidata

Data: 2026-12-03. Base `c306fb7`. Worktree `/private/tmp/posta-witness-local-pilot-20261203`, branch `codex/witness-local-pilot-20261203`. Execução @dev; **não é parecer QA independente**. Status da story preservado, sem Done e sem aceite integral de AC1–7.

## O que foi implementado

`spool-key-continuity-contract.mjs` captura os schemas dos nove namespaces e seus tipos/bytes: objetos estritos sem getters/proxies, arrays densos, decimais U64, SPKI Ed25519 canônico, unions de evidência e codecs existentes do registry/witness. Captura nomes de chave e alguns vínculos internos de digest; **não** reconstrói ainda o ledger completo, verifica as assinaturas administrativas/auditoras, comprova cobertura de origem ou aplica CAS. Um registro sintaticamente aceito não recebe autoridade.

`operational-spool-key-continuity.mjs` implementa begin/finish candidato com challenge aleatório interno, pins capturados, handle original em WeakMap, consumo único inclusive após falha, prazo monotônico e intervalo de relógio. A chave de continuidade verifica o prefixo separado e a assinatura Ed25519. As duas funções exigem NODE_ENV=test e POSTA_TEST_SLICE=1 e recusam AWS_LAMBDA_FUNCTION_NAME inclusive vazio. Sucesso conserva oito gates falsos. Não há servidor, endpoint, assinante de ledger, código chamado pelo runtime operacional ou capability de escrita.

## Validação executada

Node `v26.14.0`; dependências existentes acessadas por symlink da worktree para node_modules do checkout local, sem instalação ou consulta externa. Comandos e hashes estão no [manifesto](continuity-pilot-slice1-20261203.json).

- 25 testes dirigidos PASS: 13 novos (7 de contrato e 6 de observação) e 12 regressões de reserva, reconciliação e witness. Comparação de bytes do vetor de 868 bytes, assinatura e hash; cada campo persistente requerido; schema/protocolo/chave divergente; getters/proxies/iterador, limites, UTF-8/CRLF/duplicação; variante advance conservando registry original; resposta assinada com identidade/encarnação/cabeça erradas; handles clones/repetidos/expirados; produção/Lambda e gates fechados.
- `npm run lint`: PASS com seis informações preexistentes, sem erro. A primeira execução encontrou regex `[^]` no teste novo; corrigida para `[\s\S]` antes da execução registrada como PASS.
- `npm run typecheck`: PASS separado.
- `npm run build`: PASS separado, sem iniciar aplicação.
- `npm test`: **PASS na execução coordenada posterior**, 2.224 testes, 2.130 PASS, zero falhas/cancelamentos e 94 skips, em 254.631 ms. A primeira tentativa foi interrompida após a coordenação informar suíte concorrente no main; somente o runner desta worktree e seus descendentes foram encerrados após conferir cwd. A segunda execução começou após liberação explícita e seu log separado é `test-complete`; não se utiliza o PASS do main como substituto.

Um teste inicial de round-trip comparava protótipos de objetos; o codec witness compartilhado retorna objetos sem protótipo. A verificação foi corrigida para comparar bytes canônicos, sem mudar o codec existente, e os 25 testes foram reexecutados com sucesso nos bytes finais.

## Pendências sem redução de escopo

Este recorte cobre partes de AC1/6 e prepara a evidência de AC7. Faltam planners CAS, snapshot e histórico completos, assinatura/autorização dos intentos, consumo e índices duráveis, adapter SQLite sintético, assinante sob lock/fence, integração witness, revogação/latch, idempotência além de expiração, recuperação e ensaios multiprocessos/crash/restore (AC2–5) e QA independente. A regressão aprovada cobre somente os bytes deste recorte; mudanças posteriores terão seus próprios gates. O schema sozinho não prova nenhuma dessas propriedades.

Nenhuma chamada AWS/Cloudflare, contratação, deploy, criação/remoção de recurso externo, ACK, remoção de barreira ou envio. MAIN/DLQ e contratos existentes não foram alterados. As raízes e dados dos testes são sintéticos; o vetor de seed zero é público e apenas de codec.
