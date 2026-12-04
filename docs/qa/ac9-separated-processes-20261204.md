# AC9 — processos separados e fases do coordenador

Story 1.2, base `76ad7db`. Fixture local Linux: driver, aplicação e coordenador em processos distintos, socketpair AF_UNIX não bloqueante herdado como FD7 pelas duas pontas, limites/codificação do canal real, executor e filas reais com dados sintéticos. O teste não usa o loader systemd ou autenticação de peer da release; autoridade e supervisor continuam fixtures. Não há AWS, provedor ou envio. AC9 permanece aberto.

O launcher `tests/bench/run-schedule-separated.py` fornece os FDs e restringe o ambiente a teste. O helper de transporte é próprio da fixture e usa os codecs do canal produtivo. O launcher impõe prazo externo e encerra o grupo de teste ao expirar; não afirma limpeza após morte simultânea do launcher/kernel. Cada processo tem monitor próprio do event loop. O smoke automatizado confirma processos distintos, commits, respostas e ingressos fechados.

## Amostra de 129 contatos

Imagem `node:22.23.5-bookworm`, Linux/arm64, UID 0, rede desligada, 2 GiB e limite de 64 PIDs. Comando: `python3 tests/bench/run-schedule-separated.py --reviewed-identity-0018 --profile-coordinator 129`. O loader ESM é somente de diagnóstico: injeta temporizadores agregados nas funções carregadas em memória, sem editar arquivos produtivos no disco; pode alterar agendamento e tempos. O perfil CPU e o arquivo do loader possuem uma thread adicional de instrumentação. Host físico e serviços de fundo não estavam isolados. [JSONL completo](ac9-separated-processes-20261204.jsonl).

Os dois processos e o driver tiveram PIDs distintos; ambos filhos saíram com código 0. Foram observados sete commits de agenda, quatro de controle, head 11 e 122.882 ms totais. Máximo observado do monitor da aplicação: 10,4 ms; do coordenador: 21.846 ms. Cada rota teve apenas duas amostras; não interpretar percentis como estatisticamente estáveis.

| Sonda | Status | Maior tempo observado |
| --- | --- | ---: |
| Sessão | 200 | 24.564 ms |
| Descadastro | 404 | 37.489 ms |
| Feedback | 503 | 24 ms |
| Relatório | 200 | 47.579 ms |
| Pausa / retomada | 200 / 200 | 56.522 / 56.832 ms |

Descadastro e feedback não estão implementados nessa composição; os status não demonstram ingresso durável, assinatura SNS, supressão ou ACK. Não houve timeout nesta amostra; ela não prova limite AC9 nem se compara como A/B à fixture anterior, de topologia diferente.

## Onde o tempo foi observado

| Operação | Chamadas | Tempo inclusivo | Reconstruções V2 completas | Tempo inclusivo de reconstrução |
| --- | ---: | ---: | ---: | ---: |
| `queue.report` | 2 | 12.755 ms | 4 | 12.744 ms |
| `intake.unsubscribe.inspect` | 2 | 13.050 ms | 4 | 13.041 ms |
| `queue.control` | 6 | 32.189 ms | 18 | 28.041 ms |
| `automatic.cleanup` | 11 | 9.184 ms | 6 | 9.053 ms |
| `automatic.schedule` | 10 | 37.560 ms | 0 pelo contador deste ponto | 0 pelo contador deste ponto |
| `queue.result` | 6 | 2.059 ms | 0 pelo contador deste ponto | 0 pelo contador deste ponto |

Os tempos são agregados e inclusivos; `automatic` inclui `cleanup` e `schedule`, e o tempo de reconstrução já integra a operação. O contador cobre apenas `verifyMainCheckpointV2GatewayReadSet`, não toda computação de checkpoint. O perfil CPU completo contém 59.558 amostras, das quais `inspectFreshnessJournal` aparece em 26.462, verificação completa em 29.202 e reconstrução V2 em 30.482; essas pilhas se sobrepõem e incluem inicialização. O perfil não mede separadamente espera ou latência de cada frame FD7. O arquivo CPU local não versionado tem SHA-256 `a7c88664266a9dd5997e849318bdbbb841f266830aac32935b551406b5d21b4a`; o JSONL tem SHA-256 `b520f906a65f6b11db8a1c071c7d725fdf63f8049be0030383104fd68c9d6d6f`.

O custo de reconstrução explica grande parte do tempo inclusivo observado para essas operações nessa fixture, mas não prova causa exclusiva das pausas ou desempenho de produção. O próximo recorte é especificar e provar readsets autenticados completos de relatório, descadastro e cleanup, com revisão @architect/@data-engineer, antes de substituir reconstruções. Nenhuma verificação, fence ou prova foi removida aqui. A prova de ingresso real e o workload grande de AC9 continuam pendentes.

O loader usado na amostra tinha SHA-256 `eb8d922052ba709fce416cf87e40212c979a9e7bbb619d19cd381627ee2b781c`; o arquivo versionado difere apenas em um comentário esclarecendo a instrumentação em memória.

Fontes da fixture medidas (SHA-256): launcher `341b327536b93ddcd02295e37f3b35eac9e3871b9cdc165733b8d8d17bea6635`; driver `6d7ae40e256c451904685f4f5bbf4b7703d08d565ddbbd3e810ad19e6a08b47c`; coordenador `7b1201464dfe0db27d6f83df6aca7f523078d33628c5740177eff4cb81b2a90b`; aplicação `db47f084cfaddc885deefe0323eef581e614190444f01b7ee25e2814c50ed8d2`; transporte `b7db3d6a3d16b8b959910cf53ca7a59cb441e225cfe81cb5d3df024819686697`.

## Gates locais

Smoke Linux/Node 22: 1/1 PASS com socketpair FD7 e processos distintos. No host, lint, typecheck e build passaram; `npm test` passou com 2.196 aprovados, zero falhas e 95 skips. `npm run test:python` passou 817 testes, 94 skips, usando TMPDIR privado/canônico e GID do diretório de testes igual ao do processo. A primeira tentativa com TMPDIR padrão teve 21 erros de caminho não canônico; a segunda com `/private/tmp` teve 78 erros e seis falhas por ancestrais graváveis e GID herdado. As falhas foram preservadas e os dois grupos de testes afetados passaram na configuração privada antes da repetição integral. O smoke Linux é ignorado na suíte Python do macOS.

Logs locais SHA-256: smoke `d41b7f7fc93d425290d01d9660512ee7a51a68f320501c1b2780efb402967ae1`; lint `9dd2af66db7ea6737cbc05de4a456bf4b6fbf09d8c692220b66c4f690145fed3`; typecheck `809ef3abe4a6d21938a073d6e19ae7a489347937b99131a3ee1ed12ce36dadb5`; build `cd9e674530c7af10c01cc10624de1d37e678326eedc3129d2d390bb49009e960`; Node `734c58a975fc22a443d7d693e8ce9097e7b08108baa1c0b3070d00815208644f`; Python final `a68cb0f51ad49a9d85dd8a3ba5cfcfd224a62b164089caa0188d38f1af24fd50`. Falhas anteriores: `80c0dd16c9b6578c6d94e6dae1fc2247fb76715b6f8e81df5149d372068ef07f` e `8c646511d9cf138490e31d119880b13e9f6c1cacb0f23bec9e70a5b91e065dd5`.
