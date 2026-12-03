# Publicação V2 — QA funcional independente, 03/12/2026

**Resultado: sem defeito produtivo confirmado neste recorte.** Quatro novos casos próprios passaram, além de três regressões de publicação e uma prova de sufixo BINARY repetidas. O aceite é limitado aos cenários abaixo. Não habilita envio, não aprova implantação e não conclui AC9.

## Evidências

- `/tmp/posta-qa-publish-fastpath-final.log`: **6/6 Node22/Linux PASS, 29,263 s** — três primeiros casos próprios e três casos existentes de publicação. Container Node22.23.5-bookworm, rede externa desabilitada, concorrência de testes 1.
- `/tmp/posta-qa-publish-fence-final.log`: **1/1 Node22/Linux PASS, 8,506 s** — quarto caso próprio acrescentado depois da rodada anterior, fechamento do supervisor após reserva.
- `/tmp/posta-qa-publish-binary-final.log`: **1/1 Node22/Linux PASS** — teste existente `exclusive suffix` isolado. Ordem binária com strings vazias, Unicode e NUL; prova vinculada ao limite, recusa de omissão e de limite alterado.
- Biome: **1 arquivo PASS**, sem correção. Não repetidos lint/typecheck/npm test gerais ou benchmarks; coordenação mantém esses gates do grafo convergido.

A primeira execução dos três casos próprios teve duas falhas na montagem do teste: auditor de contadores fora de transação e uso do wrapper de cancelamento que inicia transação dentro de uma já aberta. Corrigidos somente os testes, usando transação de leitura e `executeScheduleOperationInTransaction`; a publicação 0017 já havia funcionado. Não houve alteração produtiva nem relaxamento de asserções para resolver essas falhas.

## O que foi provado

1. **Oracle e rollback normal.** Fixture com a cadeia real de migrações até 0016, três destinatários, backfill compacto e gateway. O plano de publicação seleciona a rota privada e produz 16 eventos. Um modelo de multiset aplicado às linhas normais das sete tabelas afetadas coincide com o estado SQL após o writer e seus triggers. A raiz incremental coincide com auditoria integral e os contadores passam. Rollback restaura todas essas linhas, invisibilidade dos jobs e quota; a decisão consumida continua recusada. Outra decisão gera outro nonce e publica um único marker. O teste não lê nem altera o ledger interno de captura.
2. **Fallback 0017.** Migrações reais até 0017 recusam o pin 0016; o plano não recebe `scopedStep`. Publicação pelo caminho integral ainda produz três jobs visíveis, um runtime status e contadores corretos. Isso prova comportamento de domínio/gateway, não desempenho nem seleção do executor operacional 0017 em systemd.
3. **Cancelamento concorrente entre transações.** Após preparar uma decisão, uma operação normal de cancelamento é persistida pelo gateway. Tanto a decisão antiga quanto uma nova preparação são recusadas como canceladas, sem marker e sem jobs visíveis.
4. **Fechamento de FD6 após reserva.** Fixture do loader V3 e contexto privado, diagnóstico e supervisor de laboratório. Depois de quatro etapas, o teste fecha a sessão de supervisor na leitura de compact_state quando a quinta reserva já existe. O tick falha; uma segunda tentativa não reserva novamente. Estado local: três jobs staged, zero marker/runtime/visibilidade/quota e quatro entradas de journal. Não se afirma que a quinta reserva remota foi cancelada: reconciliação permanece necessária.
5. **Fluxo operacional normal e incerto.** Repetidos os testes do autor: prova de compact_state antes/depois de reserve, nenhuma integrity_check na publicação otimizada, recibo normal consumido sob `schedule-publish`, tick seguinte sem segunda reserva e reabertura limpa. Na confirmação perdida, contexto fecha, recuperação reconcilia o mesmo journal sem nova reserva, e o estado reaberto contém um marker/runtime, três jobs visíveis e quota três.

## Revisão de contratos

O pin compilado considera 14 superfícies reais de escrita da migração 0016; triggers extras e fixture parcial recusam seleção. A decisão e o proof/conclusion usam registros privados e binding de gateway/contexto/operação/scope; a fase original acompanha o recibo confirmado. As provas são refeitas após a reserva e comparam head, posição, versão, commitment e snapshot. O gateway cerca cada prova, verifica a captura final e consome a conclusão uma vez na transação do journal/head.

Na publicação, os leitores autenticam intenção/auditoria/ator/tenant, dependências, aprovação compacta, certificado ativo, header, contadores/cota, ausência de marker/scope/runtime e parent compacto. O sufixo terminal exige a linha física autenticada do cursor e um range vazio completo posterior. O tenant na query não é prova de propriedade; os vínculos autenticados de revisão/intenção são necessários e permanecem verificados.

compact_state enumera todos os registros da campanha, incluindo invalidados, com limite 64. Só relação completa com um ativo da revisão permite o oracle de uma única mudança de estado; múltiplos ativos ou página incompleta deixam `publishReady` falso e mantêm auditoria integral. Essa ramificação foi revisada no código; **não foi construído neste recorte um histórico funcional com mais de 64 estados ou múltiplos ativos**. Os testes BINARY não são demonstração de que todos os identificadores de domínio aceitem NUL: o decoder de domínio pode recusá-los, mantendo fechamento conservador.

Tempo, janela e diagnóstico não são substituídos pela prova de linhas. O contexto conserva FD8 e clock/scope na admissão e revalidação. O teste de fechamento exercita a sessão local; não é ensaio do watchdog de produção ou do kernel sob carga. Não foram repetidas nem adaptadas ações anteriormente bloqueadas pela revisão automática.

## Hashes e desempenho

Dos 14 hashes do handoff `schedule-publish-fastpath-v2-20261203-hashes.json`, **13 coincidiram** na inspeção. O contexto compartilhado difere por trabalho FD33 informado pelo owner; o manifesto independente registra o byte atual usado nos testes. Assim, estes resultados não transformam o snapshot histórico do benchmark em prova do grafo inteiro atual. Nenhuma fonte produtiva foi editada por este QA.

O relatório do autor apresenta ganho total de 119,771 s para 99,066 s em 129 destinatários, mas piora da maior pausa de 40,825 s para 41,604 s; são números do benchmark do autor, não uma medição repetida pelo QA. Uma rodada por modo e cinco amostras por rota não sustentam p95 populacional. Initial ainda faz auditorias extensas e o batch ainda lê o parent histórico da FK. **AC9 permanece pendente**, assim como 10 mil/15 mil destinatários, disponibilidade sob supervisão real e envio externo.

File List QA: `tests/qa-schedule-publish-fastpath-v2.test.mjs`, este relatório, `schedule-publish-fastpath-independent-20261203-hashes.json` e bloco próprio da Story 1.2.
