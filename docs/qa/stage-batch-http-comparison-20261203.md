# Comparação HTTP do batch0016 — 2026-12-03

## Resultado

**AC9 permanece pendente.** O tempo total do cenário129 caiu11,22%, mas a maior pausa aumentou4,60%. O resultado não autoriza envio ou ativação e não comprova desempenho com10mil/15mil destinatários. Ambos os modos concluíram normalmente, com head7/sete reservas para129 e head5/cinco reservas para3, sem timeout ou falha.

| Destinatários | Controle integral | Batch otimizado | Variação | Maior pausa controle → otimizado |
| --- | ---: | ---: | ---: | --- |
| 3 |15,275s|15,338s|+0,41%|2,256s →2,279s|
|129|133,520s|118,535s|−11,22%|38,027s →39,775s|

No cenário129, p95 de sessão foi59,221s→40,534s e inspeção de agendamento58,998s→40,317s. Descadastro inexistente, feedback e consulta de fila ficaram próximos de37,07s→38,82s. Cada rota teve **somente cinco amostras**, portanto esse p95 é o máximo observado, não estimativa populacional estável. O heartbeat teve62/75 amostras; seu p95 foi11,033s→4,674s, mas o máximo continuou excessivo. Os cenários3 não exercitam batch, servindo como referência de ruído, não prova estatística.

## Método e reprodução

Snapshot de1379 arquivos, hashes conferidos antes/depois da cópia, manifesto `stage-batch-http-20261203-source-hashes.json` SHA256370db7bd5e9b89932b8e5a8d8c93178d7656c439448a64b334dd55bb1ee716c6. O desenvolvimento pôde continuar após captura; as rodadas usaram somente a cópia. Node22.23.5, Linux/arm64, Docker `node:22.23.5-bookworm`, rede none,128pids,3GiB, sources e node_modules montados somente leitura. Imagem SHA2567c400d78797d8cbe3f6bb21d2227b86af4cd24b0014cc9f62ff989cc16de988e.

Comando interno nos dois modos: `node tests/bench/schedule-compact-http-workload.mjs --reviewed-batch-0016 3 129`. Controle rodou primeiro; depois otimizado, sem suíte pesada concorrente deste time. Serviços de desenvolvimento ociosos do host permaneceram presentes. Não se afirma isolamento de hardware.

Controle: overlay temporário apenas de `async-commit-executor-engine.mjs`, renomeando a expressão existente `compactSelected` para `compactCandidate` e usando `const compactSelected=compactCandidate?.step==='batch'?null:compactCandidate`. Assim sóbatch volta à auditoria integral; os mesmos SQL fixos, modelo de deltas, scopes e demais fastpaths permanecem. Nenhum arquivo produtivo foi modificado. Digests executororiginal56e111a317e0549f7199e4cf6dd7acada231c1541098fe39e7d8f5b00a3d2b08; controlee07b5b228eedcdbdcbd00e52500b2075b684c3cd28ff439b6c754485cc49bad8.

O driver externo envia um grupo simultâneo de cinco requisições, espera concluir e pausa1s. Isso não é carga de chegada fixa. As autoridades e o supervisor são fixtures; aplicação e coordenador compartilham processo. Inicialização/preparação da fixture entra no elapsed total. São fixtures novas por rodada, com IDs/timestamps distintos; mesma quantidade e conteúdo comercial sintéticos. O perfil0016 não inclui os controles0017.

Respostas129: sessão200, inspeção404, token de descadastro inexistente404, feedback503 e fila503 em todas as cinco amostras por modo. Essas sondas medem responsividade de rotas, não descadastro válido, ingestão SNS ou controle de fila funcional. O campo legado `implemented` do harness não deve ser usado como aceite de funcionalidades.

## Próximo trabalho e evidências

O parent da FK da revisão ainda é lido integralmente; initial/publicação ainda executam auditorias integrais. Esses limites permanecem mesmo com o lote otimizado. O experimento não isola a duração de cada uma dessas fases e não atribui quantitativamente a pausa máxima a uma fase específica. Próximo avanço requer provas próprias e medição dessas fases, sem ampliar fastpath indiscriminadamente.

QA batch anterior: `stage-batch-independent-20261203.md` registra1/1 operacional e1/1 próprio (decisão/rollback/rebuild), sobre os bytes finais da guardaIDs/tokens. Esta medição não substitui gates gerais do graph após controles/ingress posteriores. Todos os processos da medição terminaram exit0; a janela foi liberada para infraestrutura/desenvolvimento.

Artefatos: `stage-batch-http-{control,after}-20261203.jsonl` e `.stderr`, `stage-batch-http-20261203.json`, `stage-batch-http-20261203-source-hashes.json`, este relatório e `.sha256`. A primeira tentativa de container parou antes da execução porque faltava o diretório vazio de mount node_modules; criado esse mountpoint na cópia, as duas rodadas válidas executaram integralmente.
