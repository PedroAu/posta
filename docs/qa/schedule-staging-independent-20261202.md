# QA independente — staging e visibilidade da fila

Data: 2026-12-02. Revisão local do schema, funções de domínio e leitores. Nenhuma edição de produção por QA.

## Resultado dirigido

10/10 testes em Node 22.23.5, container sem rede, repo somente leitura, execução serial: três testes de engine, quatro de leitores HTTP/worker e três contraprovas independentes. Log `/tmp/posta-qa-staging-directed.log`. Biome lint do teste novo passou.

A revisão detectou que a retomada de stage existente e publicação não comparavam `authority_generation` nem recomputavam `materialization_id` com instalação/geração atuais. Dev confirmou e corrigiu ambos os caminhos. Contraprovas recusam continuação em outra geração e publicação em outra instalação/geração; o histórico privado fica preservado. A contraprova foi executada já após a correção, não foi registrada execução da versão anterior.

Outra contraprova usa duas conexões reais SQLite: a transação de publicação mostra os dois jobs apenas para o próprio escritor; o observador continua vendo zero. Rollback restaura header building e nenhum marcador de materialização. Commit posterior publica os dois jobs e exatamente um marcador.

O conjunto existente repetido exercita lotes 128/129, rollback de lote, cursor obsoleto, cancelamento e consentimento alterado, HTTP entre lotes, inbox/report/unsubscribe privados, worker sem chamadas antes da publicação, pause/resume/cancel depois dela, uma chamada SMTP sintética sem duplicação e preservação de job legado aceito na migração0011. SMTP foi substituído por transporte local de teste: nenhuma mensagem externa foi enviada.

## Limites

Esse recorte não liga scheduler automático nem demonstra materialização selada por autoridade, recuperação integrada de stage/publish, amostra de relógio/diagnóstico ligada ao commit ou baseline AC9. As funções recebem argumentos do futuro chamador privado; ready/now nos testes são sintéticos. Full scans de aprovação e publicação ainda existem. A disponibilidade HTTP entre lotes não mede latência sob carga nem substitui as quatro sondas exigidas por AC9.

Migração0011 e V2 ainda exigem transição operacional autenticada; o teste de migração local não autoriza alterar geração existente. O snapshot foi capturado durante desenvolvimento concorrente; alterações posteriores precisam de nova associação aos hashes em `schedule-staging-independent-20261202-hashes.json`. Nenhum critério da Story 1.2 encerrado por esta revisão.
