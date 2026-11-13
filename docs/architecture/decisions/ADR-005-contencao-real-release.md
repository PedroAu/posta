# ADR-005 — Limites e opções de contenção da release anterior

- **Data:** 2026-11-03
- **Estado:** parecer arquitetural; nenhuma alteração do critério de aceite ou aprovação de rollback
- **Escopo:** Story 1.1 e release de 21/10/2026 identificada nas ADRs 003/004
- **Fontes:** [Story 1.1](../../stories/1.1.story.md), [ADR-003](ADR-003-rollback-aprovacoes.md), [ADR-004](ADR-004-confinamento-rollback.md), [canários](../../qa/story-1.1-docker-rollback-canary.md), pacote `infra/aws/bundle/posta-first-campaign-20261021-ccea700c/source.tgz`.

## Resultado

**O procedimento com o entry point original ainda não é comprovável pelos mecanismos testados.** Não se declara impossibilidade de construir um mecanismo de contenção, mas os controles existentes não atendem simultaneamente ao requisito de inicialização da release anterior, worker desligado e ausência de escrita no banco restaurado. Esta decisão não altera a Story 1.1 nem equivale a seu aceite.

## Evidência concreta

1. O `server/index.mjs` do pacote chama `createApp()`, inicia `app.listen()` e arma incondicionalmente `setInterval(() => tick(), 2000)`. Não foi identificado parâmetro para desarmar o timer neste entry point.
2. `createStore()` abre SQLite mutável, executa DDL e `PRAGMA journal_mode=WAL`; `createApp()` executa incondicionalmente `UPDATE jobs ... WHERE status='processing'` na inicialização e pode salvar campanhas. Mesmo que a fixture não tenha linhas afetadas, o comando é uma tentativa de escrita e a ausência de linhas alteradas não comprova execução em SQLite somente leitura.
3. O canário Docker em rede `none` e SQLite somente leitura observou falha `attempt to write a readonly database` para o UPDATE equivalente ao startup e dois ticks do timer. Ele **não executou a release**, logo não estabelece seu comportamento completo, mas invalida a hipótese de que somente essas duas medidas comprovem partida funcional sem worker.
4. O preload exploratório bloqueou apenas `globalThis.setInterval`: um intervalo obtido de `node:timers` e `setTimeout` encadeado continuaram executando. Isso mostra lacuna da técnica testada, não prova que toda instrumentação seja impossível.
5. Bloqueio de rede de saída e gates desligados reduzem exposição, mas não detêm os agendamentos internos ou escritas. Bloqueio externo de ingressos HTTP não detém o worker. A execução em banco descartável protege o original, mas não demonstra que o binário permaneceu sem escrita.

## Opção de engenharia ainda investigável

Um **runtime instrumentado e isolado**, identificado como tal, pode ser avaliado sem alterar os bytes do pacote. Não constitui por si só execução comportamentalmente intacta. O desenho candidato deve incluir:

1. **Antes da carga:** verificar tar, fontes, imagem, runtime e dependências; usar cópia sintética de restauração verificada e ambiente sem credenciais, Docker socket ou montagem de origem operacional. Aplicar rede `none`, limites de processos, filesystem controlado e bloqueio de ingressos diretos antes do processo iniciar.
2. **Barreira de worker comprovada:** criar mecanismo de instrumentação que seja instalado antes do entry point e bloqueie todos os caminhos de scheduler presentes nas fontes e dependências efetivamente carregadas, incluindo timers globais, `node:timers`, promises/encadeamento e processos filhos. Os canários devem tentar os mesmos caminhos em ordem variada e ser observados por período superior ao intervalo real; falha ou caminho não auditado encerra o ensaio. Proteger a barreira contra remoção e registrar suas limitações de cobertura. Uma simples interceptação de `setInterval` global já demonstrou ser insuficiente.
3. **Dados e startup:** não suprimir, converter em sucesso ou ocultar o `UPDATE` ou DDL do artefato anterior. A tentativa com SQLite imutável deve ser medida como falha se interromper o startup. Uma cópia descartável gravável pode medir compatibilidade e comparar os estados e todas as tabelas, WAL e ledger antes/depois, mas esse teste **não cumpre** a condição literal de nenhuma escrita no banco restaurado. A cópia é apenas experimento separado, nunca a base operacional ou prova de rollback aprovado.
4. **Ingressos:** a fronteira externa só pode expor rotas explicitamente analisadas e necessárias, com autenticação e allowlist; negar todos os demais métodos, caminhos, redirects e acesso direto. Testar mutações, `/u`, webhooks, provider-check, caminhos codificados e fuga do proxy. O bloqueio de ingressos não substitui a barreira interna de worker.
5. **Provas sem mascaramento:** auditar execução do callback de `tick`, tentativas de DB/FS e chamadas de provedor, demonstrando ainda que canários positivos falham sob a política ativa. Registrar hashes de todos os artefatos, intervenções do runtime, métricas, datas e comparações de dados. Distinguir tentativa de escrita de alteração observável. A release antiga deve ler dados representativos com sessão sintética, sem alterar grupos e histórico; falhas de startup, interceptações não cobertas ou dados divergentes são FAIL.

A opção exige implementação e revisão independentes do harness. Enquanto a Story exigir ausência de escrita, o UPDATE incondicional observado torna incompatível o teste com SQLite somente leitura *a menos que* se demonstre uma contenção que não esconda a tentativa nem altere a semântica de sua execução. Um runtime que substitua esse UPDATE por um no-op testa uma variante adaptada: útil para diagnóstico, insuficiente como prova da release original.

## Alternativa operacional segura para avaliação de produto

Preservar schema/ledger `0002`, seu histórico e o backup verificado; manter envio, ingressos e worker efetivamente contidos; usar o leitor autenticado somente leitura já criado para auditoria; aplicar correção forward em uma versão nova. O backup deve ser restaurado e comparado em fixture, e a versão nova requer testes de isolamento, integridade e ausência de envio. Essa alternativa pode oferecer recuperação sem iniciar a release antiga, mas **não satisfaz o critério vigente de rollback funcional da Story 1.1**. Apenas uma revisão explícita de arquitetura e produto, com critérios verificáveis e registro da mudança, poderia substituir esse critério; não se deve alterar status ou alegar paridade por força desta ADR.

## Decisão para o gate atual

- Rollback da release anterior: **não comprovado**; não iniciá-la sobre banco operacional.
- Backup/restauração e leitor: aceitar apenas as provas especificamente registradas para os bytes e fixtures testados; não inferir deploy ou recuperação do host.
- Continuidade: implementar canários e harness propostos em ambiente isolado ou desenvolver correção forward em trabalho paralelo que não pressuponha aprovação da 1.1. Qualquer escolha de mudança do critério deve ser tratada no processo de produto, mantendo transparência sobre a garantia perdida.
