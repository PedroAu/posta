# AC9 — reutilização local de nós vazios durante reconstrução

Story 1.2, candidato local sobre `95881ac`. AC9 continua aberto; não há envio, AWS ou promoção operacional.

O perfil de 129 contatos mostrou reconstrução completa V2 e HMAC entre os custos. Dentro de cada chamada síncrona de `createRowMultisetV2`, o candidato calcula cada hash de nó vazio uma vez por profundidade para a chave e namespace dessa reconstrução. O mapa é local, descartado ao retorno; não guarda prova, estado de banco ou capacidade entre transações ou esperas. Raiz, provas, fence, FD7 e política de autoridade não mudam.

O vetor fixo verifica a raiz anterior, multiplicidade, pelo menos nove chamadas ao fence, provas de presença e ausência, raiz forjada e fence recusado. Os 17 testes dirigidos Node 22/Linux incluíram provas primárias, fallback 0017, HTTP/FD7, sessão expirada e supervisor revogado. Um teste HTTP adicional verifica feedback fechado (503) e relatório, pausa e retomada (200), com autoridade e dados sintéticos. Nenhum destes testes comprova recebimento real do feedback.

## Ensaio exploratório de 129 contatos

Duas rodadas sequenciais, uma por código, Node 22.23.5/Linux arm64, UID 0, rede desligada, limite 2 GiB e 64 PIDs, mesmo workload `--reviewed-identity-0018 129` com V8 CPU profiler no processo filho. Aplicação e coordenador compartilham processo; supervisor e autoridade são fixtures. O host compartilhado não estava isolado. A instrumentação temporária do driver foi retirada após a medição e não altera o código de produção.

| Intervalo ou sonda | Base | Candidato |
| --- | ---: | ---: |
| Total | 146.533 ms | 130.500 ms |
| Preparação / trabalho / encerramento | 17.514 / 124.512 / 4.508 ms | 13.728 / 91.549 / 25.223 ms |
| Pausa máxima observada | 42.801 ms | 22.236 ms |
| Máximo feedback (503 fechado) | 47.291 ms | 39.754 ms |
| Máximo relatório / pausa / retomada (200) | 47.090 / 48.587 / 32.564 ms | 22.456 / 41.056 / 43.964 ms |

Cada rodada observou sete commits de agenda e quatro de controle, três amostras por rota, sem timeout. Feedback e descadastro seguem não implementados nessa composição. O perfil integral registrou 70.881 amostras na base e 63.617 no candidato; HMAC em folha teve 5.195 e 3.390 amostras, respectivamente. Esses totais incluem inicialização e trabalho concorrente; não são latências por fase. Os resultados completos são [base](ac9-empty-rebuild-baseline-20261204.jsonl) e [candidato](ac9-empty-rebuild-candidate-20261204.jsonl).

Uma execução por versão não prova ganho estável, e a retomada foi mais lenta na amostra candidata. Não há extrapolação para 15 mil jobs nem latência produtiva. As pausas longas e sondas reais de ingresso continuam pendentes de medição. AC9 não foi aceito.

Hash SHA-256 da fonte base `ae4f8603d3292fd51dd3c4f74346ea66faf3ba8196f2ad0794d95001ef4bd7bd`, candidata `6b26327d29d96c8a6dd03475ed72dbd1efacb94decbdffcf186a3c8359157682`. Perfis locais não versionados: base `64437e8ea94c9c48b8b77186a75bdf46ecada35043b79dae362349242a7e476f`, candidato `48a5422dee4367a80fcb8c29214f43941781b34d227017ad3545dd22b4030231`.

QA independente, gate combinado e benchmark representativo em processos separados continuam necessários antes de qualquer integração ou conclusão de AC9.

## Gates locais

`npm run lint`, `npm run typecheck` e `npm run build` passaram no host; `npm test` terminou com 2.284 testes, 2.189 PASS, zero falhas e 95 skips em macOS/Node 26. O novo teste HTTP é um dos skips nessa plataforma e foi executado separadamente em Linux/Node 22. Os logs locais em `/private/tmp/posta-ac9-{lint,typecheck,build,npm-test}-20261204.log` têm SHA-256 respectivamente `752521c8e9cc0856c602f341d27366533bcc24b2312ec465de240eed15455eba`, `809ef3abe4a6d21938a073d6e19ae7a489347937b99131a3ee1ed12ce36dadb5`, `df5bb8c65f15cd2b67e8cbaf855ade52b0847eac865711efe2fe419b2cd6d8a3` e `f12112ef42f1dec812240c8d096e2d175d554947816f577e3bd455e27be1d4bb`. O teste do vetor foi repetido após ajuste da asserção de fence para aceitar verificações adicionais.
