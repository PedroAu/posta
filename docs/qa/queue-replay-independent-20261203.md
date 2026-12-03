# QA independente — replay readonly de queue.control

03/12/2026 · @qa · Story 1.2

Revisão concluída sem defeito novo identificado no recorte. Os sete hashes congelados foram conferidos antes e depois da rodada. O retorno abreviado é exclusivo de uma operação histórica autenticada; não repete o controle. Nenhuma fonte produtiva foi alterada pela QA.

## Execução independente

**10/10 PASS**, zero falhas/skips, Node 22.23.5/Linux em Docker sem rede, 37,087991059 s. A fixture privada de main exige UID root dentro do container; o workspace foi montado somente para leitura. Foram executados em série:

- `tests/queue-replay-readset-0018.test.mjs`: cinco casos do autor.
- `tests/queue-replay-operational-0018.test.mjs`: três casos do autor.
- `tests/qa-queue-replay-readonly-0018.test.mjs`: dois casos independentes.

Log: `/tmp/posta-qa-queue-replay-readonly-0018.log`. Biome direcionado ao arquivo QA passou. Não foi repetida suíte geral, benchmark ou ação QA anteriormente bloqueada.

A contraprova operacional própria mantém observeHead pendente depois de um controle local confirmado. Outra tentativa concorrente recebe503. A expiração da sessão durante o await impede o replay com401; depois de restaurado o relógio da fixture, a mesma requisição autorizada retorna o resultado histórico. Snapshots das operações, estado de controle, runtime, jobs e journal permanecem idênticos; posição do head e número de reservas também. Isso exercita a reautorização posterior ao await e a liberação de domainBusy após erro. Não é evidência de relógio produtivo ou provedor externo.

A segunda contraprova revoga uma prova explicitamente e recusa seu uso. Outra prova encontra guard síncrono false no finish e fica consumida; repetir finish não a recupera. Uma prova nova válida retorna a metadata e também só pode ser consumida uma vez. `total_changes()` e compromisso global não mudam durante essas leituras.

A regressão reproduz0017 com auditorias integrais e0018 sem integrity_check global no replay, ambos sem reserva/journal adicional; FD6 revogado durante observe impede resposta. Também reproduz ausência provada, fingerprints divergentes, outro ator/campanha, logout/expiração/owner/demo/tenant, progresso de cleanup alterado, esquema desconhecido e resultado histórico após mudança posterior de estado.

## Revisão da composição

A prova usa o catálogo de negócio inteiro:0018 exato admite a otimização;0017 exato retorna ao caminho integral; desconhecido recusa. Ausência da operação só retorna ao caminho integral depois de uma página completa autenticada. Índices obrigatórios ausentes ou prova inválida não são tratados como ausência ou autorização de downgrade. A recusa de índice ausente foi revista no código; não foi fabricada corrupção de índice/checkpoint nesta rodada.

A consulta prende sessão, usuário e tenant à mesma raiz, verifica owner/tenant/demo e expiração e exige operação inteira com cardinalidade1 e multiplicidade1. ID, tenant, ator, campanha e fingerprint são cotejados; o fingerprint inclui action, confirmName e expectedVersion. A imagem canônica inteira, request, conexão/gateway, root, owner/tenant e usuário ficam associados à marca privada. O finish consome a marca, reemite a prova e compara usuário e OLD inteiro; não aceita UUID ou objeto plain como autoridade.

O contexto mantém exclusão local antes do primeiro await, confere FD6 e cabeça remota CONFIRMED e compara version/position/commitment/snapshot novamente. Depois do finish, relê a cabeça local e checa supervisor antes de devolver. Qualquer falha segue finally, que revoga a prova restante e libera domainBusy. O teste operacional não modifica manualmente journal/head: as recusas de mudança de raiz e progresso são exercitadas pelos testes de domínio com mutações funcionais pelo gateway.

A metadata preserva semântica histórica: expectedVersion refere-se à requisição original, não ao estado corrente da campanha; cancel mantém cleanupPending histórico nesse endpoint. queue.result continua responsável por editorial atual e digest/chunks. Os caminhos de primeiro controle, cleanup, report e leitura de resultado não foram abreviados. O módulo de replay não chama provider, reserva, writer ou cleanup.

## Limites e continuidade

O POST HTTP ainda carrega queue.result em blocos e percorre auditorias integrais. Estes testes não demonstram melhoria de latência, disponibilidade HTTP ou AC9. O índice novo altera indexCatalogHash e compromisso global onde a tabela existe, inclusive0017; exige reconstrução/cópia, geração e seleção válidas, sem reindexar geração ativa. Pins dos writers e plano selado0013 não foram promovidos.

A autoridade e o supervisor dos testes são fixtures; não se demonstram autoridade externa, exclusão entre processos, IAM/AWS, envio ou seleção produtiva. A rodada não acrescenta prova de crash/recuperação de escrita porque este caminho é somente leitura; o autor registra regressões operacionais anteriores no relatório de implementação. Gate geral convergido e benchmark coordenado continuam pendentes. Nenhum AC ou story foi concluído.

## File List QA

- `tests/qa-queue-replay-readonly-0018.test.mjs`
- `docs/qa/queue-replay-independent-20261203.md`
- `docs/qa/queue-replay-independent-20261203-hashes.json`
- Bloco QA correspondente em `docs/stories/1.2.story.md`
