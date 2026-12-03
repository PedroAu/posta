# QA independente — deltas líquidos V2, 02/12/2026

Story1.2/ADR019. **7/7 dirigidos Node22 PASS**: quatro testes do implementador e três próprios. Biome do novo arquivo PASS. [Hashes](main-net-delta-v2-independent-20261202-hashes.json). Os oito hashes do manifesto do implementador conferiram; kernel `d55923c2ed3d5daa15c6e76ef44001f81704757dad76111593a79d36920acc78`, gateway `4b35d281a1dd3be2e8d4cd800ff1803abfd33379f997f147b0671fb9f12ba527`.

## Revisão do algoritmo

O caminho serial continua disponível e inalterado como referência. O novo kernel copia os bytes, agrupa por chave HMAC e recusa divergência de imagem sob a mesma chave. Todas as imagens tocadas comprovam seu count inicial contra a mesma raiz, inclusive imagens intermediárias com saldo zero. A simulação percorre cada evento original e confere count da imagem, count global, inteiros seguros e capacidade temporária. Somente depois escreve os saldos finais que mudaram, com caminho atual, CAS da raiz e savepoint.

A ordem lógica dos eventos governa capacidade e underflow. A ordem em que os grupos líquidos são materializados é diferente e fica privada na mesma transação síncrona. Um teste próprio mantém um caso válido no qual a aplicação física dos grupos difere da ordem dos deletes/inserts originais; sua raiz final permanece igual à serial.

Quando não há imagem repetida, a variante usa o kernel serial. Índices distinctRows descartam saldo zero apenas depois de validar a sequência primária. Os dois índices ordenados originais continuam aplicando sua sequência de mudanças. Falha do kernel não conserva uma raiz JS avançada; rollback do chamador restaura a raiz anterior. Não foi introduzido await, SQL de varredura de tabela de negócio ou mudança na captura SQL/codec/budgets.

## Contraprovas funcionais próprias

`tests/qa-main-net-delta-v2.test.mjs`:

1. Dezesseis sequências determinísticas de48 eventos sobre seis imagens tipadas, incluindo NULL, duplicatas, int64 mínimo, bytes TEXT legados/NUL, BLOB FF00 e Unicode. Cada raiz/count/distinct é comparada com o kernel serial; a raiz também é comparada ao multiconjunto em memória, com auditoria integral da árvore e provas das seis contagens finais.
2. Casos de underflow por imagem mesmo com count global não negativo, excesso temporário de capacidade com saldo final cancelado, sequência válida com mudança de ordem dos grupos e ciclos de duplicatas. Serial e líquido concordam; rollback externo recompõe a raiz inicial.
3. Fluxo SQL normal com REPLACE que colide em duas chaves, duplicatas PKNULL, updates repetidos que voltam à imagem original e savepoint descartado. Raiz final confere com reconstrução física completa, read-set comprova cardinalidade3 em duas imagens distintas, índice ordenado preserva a linha original e reabertura após rollback restaura as quatro linhas anteriores.

Estes são testes funcionais normais. Não foram repetidos ou adaptados exercícios de captura anteriormente bloqueados, nem manipulados nonce/ledger/fences para contornar aquela restrição.

Os quatro testes do implementador repetidos também cobrem mais de256 imagens na multiprova e604 eventos de contador. Foi reproduzido o diagnóstico de156.436 alterações SQLite no serial contra518 no líquido, com a mesma raiz. Essa redução local não é uma medição de latência operacional.

## Execução e limites

`docker run --rm --network none --pids-limit 32 -v /Users/pedroaugusto/Documents/Pedro/Emails:/workspace:ro -w /workspace node:22.23.5-bookworm node --test --test-concurrency=1 tests/qa-main-net-delta-v2.test.mjs tests/main-checkpoint-v2-net-delta.test.mjs`

Log `/tmp/posta-qa-main-net-delta-v2.log`: sete PASS, zero falhas/skips, cerca de4,29s. A suíte npm integral existente não foi iniciada novamente. Seu log `/tmp/posta-net-delta-full.log` ainda não tinha resumo terminal no momento desta conferência; este relatório não declara seu resultado final.

Os hashes e JSONL HTTP antes/depois foram conferidos, sem repetir o benchmark. No cenário129, tempo completo foi141.506,44ms→137.787,206ms e maior atraso de heartbeat24.027,302ms→22.806,344ms, com head7/reservas7 nos dois casos. Cada uma das cinco sondas teve oito amostras nesse cenário; no cenário3, seis. Sessão/feedback/controle retornaram503; inspeção/descadastro404; quatro operações constam como não implementadas. Isso mede atraso do harness, não sucesso funcional das operações concorrentes exigidas por AC9.

O ganho global de aproximadamente2,6% é modesto e não elimina full-readset/validações restantes. Não há workload10k/15k, prova de supervisão operacional sob essa carga, AWS, envio ou implantação. **Sem defeito funcional confirmado neste snapshot; AC9, admissão e produção permanecem fora deste aceite.**
