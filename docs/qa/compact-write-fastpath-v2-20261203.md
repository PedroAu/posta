# Escrita compacta com readset completo — 2026-12-03

Story 1.2, implementação @data-engineer do contrato aprovado em ADR019. Sem AWS, envio ou abertura da ativação produtiva. A revisão QA independente e AC9 permanecem pendentes.

## Implementação

O contexto reconhece somente uma decisão original e ativa para `compact-start`, `compact-page` ou `compact-activate`, vinculada ao scope FD6 e seu operationId. Uma solicitação pública, flag ou callback não emite esse vínculo. O gateway consulta o head pelo verificador original, exige o mesmo gateway e a raiz selecionada, e executa o batch fixo completo com provas de intervalo, cardinalidade e linhas primárias. A capability emitida fica em WeakMap e não sai da composição privada.

Na transação de leitura, a prova é consumida antes da espera remota. Depois de reserve/observe e fence, o executor abre nova transação e repete a prova inteira. Uma prova anterior não inicia a mutação. Savepoint privado aleatório prende a capability à transação; sua perda impede consumo. No máximo uma prova compacta pode estar ativa na conexão. Close e abort revogam o estado. O executor preserva ainda seu marcador de propriedade externo e o verifica antes do journal/commit.

O handler fixo recebe somente os sete statements SQL compactos. INSERT e CAS exigem exatamente uma linha alterada, e a visão de transação é revogada ao terminar. O gateway compara **todos** os eventos capturados às imagens canônicas esperadas por passo: tabela, insert/delete, ordem OLD→NEW, quantidade e bytes tipados. Mudança extra ou divergente aborta antes de atualizar a raiz/journal. O kernel de multiconjunto existente ainda valida as imagens anteriores, multiplicidades e atualizações de índices.

A conclusão opaca vincula decisão, scope, conexão, transação e raiz anterior/nova. O executor a consome uma vez antes de escrever journal/head na mesma transação. Após confirm/observe, o resultado interno original permite ao contexto comparar head e raiz atuais; não permite reutilizar a conclusão. Erro remoto permanece incerto e recovery conserva full audit.

## Schema e limites da cobertura

Os quatro objetos de negócio escritos são `campaign_revision_validations`, `campaign_revision_validation_pages`, `campaign_revision_validation_tip` e `campaign_revision_validation_active`. Suas tabelas, FKs, UNIQUE/PK, índices e guards devem corresponder ao catálogo compilado e revisado da 0013. A cobertura recusa triggers e índices extras mesmo em um schema recém-selecionado que tenha uma raiz válida. As três capturas de cada tabela são verificadas pelo gateway ao abrir; o schema global imutável continua confrontado em cada raiz/prova. A cache da cobertura contém apenas a confirmação desse schema imutável, nunca uma afirmação sobre dados não lidos.

Provas de ausência do header determinístico e de páginas zero/próxima complementam tip/active e todas as linhas de FK/guards. Linhas criadas no mesmo scope são conferidas contra imagens exatas, sem depender de uma constraint para provar o estado anterior. A matriz de cobertura está em `compact-write-readset-contract-proposal-20261203.md`.

Não foram alterados capture SQL, codecs, net delta, schema de negócio ou migrações. Stage, publish, consentimento, autenticação e outros fluxos continuam com full audits. A evidência de seleção mantém `snapshotVerified:false` e `readSetVerified:false` para integridade física global; apenas o readset específico do passo é verificado. Bootstrap/recovery continuam reconstruindo o estado inteiro sob exclusão física.

## Testes

- Primeiro recorte integrado: 19/19 Node22 (contexto V3 real em laboratório, commit/reopen, confirmação incerta e recuperação, provas de ausência).
- Recorte de cobertura: 6/6 Node22 (schema extra, capabilities falsas e medição por statement dos full audits).
- O teste funcional demonstra zero `PRAGMA main.integrity_check(1)` nos três passos compactos; initial/publish mantêm pelo menos quatro inspeções cada. Reabrir o contexto faz auditoria completa e conserva cinco commits, uma validação e três jobs visíveis.
- Teste do comparador de deltas usa somente arrays em memória: sequência, tabela, kind, bytes e quantidade divergentes são recusados. Não leu nem alterou ledger de captura e não repetiu o exercício QA anteriormente bloqueado.
- Empacotamento: 19/19 Python PASS; lint e typecheck PASS. Logs `/tmp/posta-compact-fastpath-package.log`, `/tmp/posta-compact-fastpath-lint-final.log`, `/tmp/posta-compact-fastpath-typecheck-final.log`.
- Rodada final: **26/26 Node22 PASS**, exit 0, 56401 ms, `/tmp/posta-compact-fastpath-final.log`. Inclui seleção indexada, contexto V3, schema, readset e fastpath. Os resultados anteriores são subconjuntos, não somados como testes únicos.
- Benchmark será registrado abaixo. Rodadas gerais intermediárias com graph em edição não são aceite; a equipe coordena a próxima suíte geral após freeze.

## Limitações remanescentes

Correção documental em 2026-12-03: a linha de aprovação é pequena e NÃO contém payload; os blobs estão em `campaign_revisions.payload` e `entities.data`, acessados pelos guards de initial/publicação. A atribuição anterior à tabela de aprovação estava incorreta. Stage e publish ainda precisam do inventário completo de predicates/guards antes de receberem contrato semelhante. Portanto o novo caminho reduz trabalho repetido mas não estabelece custo independente da audiência. Não há aceite AC9, 10k/15k, quatro endpoints concorrentes funcionais ou envio real. Resultados de sondas fechadas em fixtures medem latência, não funcionalidade dos endpoints.

## Benchmark e controle de comparabilidade

Node 22.23.5 em Docker sem rede, mesmo harness `schedule-compact-http-workload.mjs 3 129`, host liberado após os ensaios de infra e sem suíte pesada paralela. A aplicação e coordenador compartilham processo, com driver HTTP externo e autoridade/supervisor sintéticos.

A primeira rodada posterior completou 3 contatos em 14136.448 ms e 129 em 109113.956 ms, sete reservas/head 7. Para 129, heartbeat máximo 28530.890 ms e p95 da inspeção 44187.562 ms; demais sondas cerca de 27575 ms. A comparação com 102472 ms do recorte anterior **não é causal**: a sessão agora responde 200 e executa trabalho de autenticação, enquanto antes respondia 503. Não houve alegação de melhora ou aceite com esses números.

Para controle no mesmo workload atual, foi criada uma cópia temporária de `async-commit-executor-engine.mjs` com apenas `const compactSelected=false`, forçando as inspeções completas existentes. O Docker monta esse único arquivo readonly sobre o executor, mantendo os demais bytes atuais. Nenhum arquivo produtivo, flag de runtime ou autorização foi alterado; o controle aumenta auditoria. A fonte temporária fica em `/tmp/posta-compact-fullaudit-executor.mjs`. As duas rodadas mantêm autenticação atual; comparar os resultados abaixo, sem tratar uma rodada de cada como distribuição de desempenho produtiva.

As duas rodadas terminaram com exit 0, sem failure/timeout, mesmas quantidades de reservas e heads (5 para 3 contatos; 7 para 129). Fontes brutas: `compact-write-fastpath-http-control-20261203.jsonl` e `compact-write-fastpath-http-after-20261203.jsonl`.

| Métrica | Controle full audit | Fastpath | Interpretação |
| --- | ---: | ---: | --- |
| Total 3 contatos, ms | 14676.787 | 14136.448 | diferença pequena nesta rodada |
| Total 129 contatos, ms | 128875.741 | 109113.956 | redução de 15,33% |
| Heartbeat máximo 129, ms | 25265.394 | 28530.890 | piora de 12,92% |
| Inspeção p95, ms | 41533.215 | 44187.562 | piora |
| Sessão p95, ms | 28735.908 | 27574.075 | melhora limitada |
| Descadastro p95, ms | 41533.524 | 27577.852 | resposta 404, não valida descadastro |
| Feedback p95, ms | 41538.669 | 27575.417 | resposta 503, não valida processamento |
| Controle fila p95, ms | 41536.800 | 27574.210 | resposta 503, não valida controle |

Cada sonda teve cinco amostras no cenário 129. Sessão retornou 200 em ambas; o campo estático `implemented:false` do harness não foi atualizado e 200 isolado não comprova seu contrato funcional. Inspeção retornou 404. O gerador aguarda cada grupo de requisições antes do próximo, portanto mede esse padrão de concorrência, não uma taxa fixa de chegada. IDs/instantes sintéticos e uma única rodada por variante limitam a inferência. **Não há melhora demonstrada de latência máxima nem aceite AC9.**

Hashes: executor produtivo `96bdd3c80016a9add0189462bdc4e5714984f581ea217a7161c22f328702a940`; cópia de controle `47475e74d66c9de4fe998181a333fff931bd3235aa6f753927d12074b1ffa0ab`; workload `0b3d4b3e33b0e2aaa5a34cd8e73d21b8ed14bf42e9fb05af43600cf3bde24c94`; child `7b089b577ce3eb158ae2fe2f1868bfe95047a3e56c95ebab1394561296b1fb69`; aplicação `9549b2366f050aa3fea7949752a5dcc91d5f3730efe28db3d37e159e749cb30c`.

Próximos passos técnicos: QA independente do lifecycle das capabilities e transações; portar leituras de sessão aos índices já existentes para evitar full audits concorrentes; cobrir stage/publish e substituir leitura monolítica de aprovação por projeção equivalente. A medição não justifica retirar nenhum desses guards sem provas próprias.
