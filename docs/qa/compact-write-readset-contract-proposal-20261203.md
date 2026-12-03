# Proposta de contrato para escrita compacta com readset completo

Recorte @data-engineer, Story 1.2. Proposta para decisão de @architect; não altera a semântica de admissão nem elimina full audits neste estado. Base: commit 995d4e0 e ADR019.

## Escopo fechado

Somente `compact-start`, `compact-page` e `compact-activate`, produzidos pela decisão original do scheduler V2 e executados pelo handler fixo. Consent, autenticação, schedule-operation, stage, publish, APIs legadas e qualquer decisão sem projeção compacta mantêm o verificador completo. `snapshotVerified` continua falso para estado físico global não auditado.

## Cobertura das leituras implícitas de escrita

| Operação | Leituras dos guards/SQL | Prova / origem |
| --- | --- | --- |
| Header INSERT | Ausência de ID; compact por revisão/tenant/campanha/hash e ativo | Ausência exata adicionada; linha compact já provada |
| Página zero INSERT | Ausência (ID,0); header e limite de quantidade | Ausência exata adicionada; header recém-criado pelo handler |
| Tip INSERT | Ausência da revisão; header/página zero; previous NULL | Tip opcional provado ausente; duas linhas criadas pelo handler |
| Tip RESET | Tip OLD; novo header/página; previous=OLD validation | Tip provado; novas linhas do handler; WHERE/CAS exatos |
| Página seguinte INSERT | Ausência (validation,position+1); header; página anterior incompleta e quantidade | Ausência exata adicionada; header/página anterior e membros da página já provados |
| Tip ADVANCE | Tip OLD; header e próxima página | Tip/header provados; próxima página escrita no mesmo scope |
| Active INSERT | Ausência da revisão; tip/página completa/compact ativo | Active opcional provado; demais linhas provadas |
| Active SWAP | Active OLD; tip/página completa/compact ativo | Active, tip, página e compact provados; WHERE/CAS exatos |

As FKs de header→compact e página→header são cobertas pelas mesmas provas ou pelo resultado local do INSERT anterior. Os triggers dessas quatro tabelas são guards e captura, sem writes indiretos para contadores ou jobs. O schema exato é pinado pelo gateway. Se o schema mudar, reavaliar a cobertura em vez de aceitar um catálogo anterior.

O batch também prova intenção/audit, ator/tenant/meta, aprovação, compact/sidecar, roots de dependência, stage/materialização/certificado/cotas, páginas de membros, contatos/epochs/supressões. Uma consulta parcial não pode ser convertida em ausência: exige faixa completa, cardinalidade, multiplicidade e linha física vinculada à folha primária.

## Proposta de lifecycle privado

1. O contexto resolve a decisão original por WeakMap; somente step compacto elegível pode solicitar o caminho otimizado. Não aceitar flag, callback genérico, JSON ou SQL externo como certificado.
2. Dentro da transação de leitura do executor, autenticar journal+catálogo contra o head e executar novamente o batch fixo completo. Emitir recibo opaco ligado ao gateway/conexão, schema/catalogue, raiz/head, operação/authorityId, scope do supervisor e revisão da decisão. Ele não atesta a integridade de dados não consultados.
3. Após reserva/observação externa e novo fence, abrir transação de escrita e emitir uma nova prova do mesmo contrato contra a raiz/head atual; comparar com a reserva. O recibo da transação anterior não sobrevive como autorização de escrita.
4. `beginMainCheckpointV2Mutation` prende a raiz anterior. O handler fixo revalida sua decisão, escreve apenas os statements compactos, e registra conclusão privada somente depois de retorno síncrono bem-sucedido. Qualquer await, erro, mudança de step ou CAS sem efeito fecha a tentativa.
5. `finishMainCheckpointV2Mutation` autentica OLD/multiplicidade e aplica os deltas e índices. Vincular uma conclusão opaca à mesma decisão/scope e à raiz anterior/nova. Não permitir que um `computeGateway` avulso faça esse papel. Consumir conclusão ao inserir journal/head na mesma transação.
6. Após commit/confirm/observe, o contexto verifica head/raiz contra a conclusão e fence antes de encerrar o scope. Recibo concluído não é permissão para outra operação, conexão, raiz ou geração. Falha de transporte fica incerta e exige recovery existente com full audit.

Confirmar com arquitetura quais emissores ficam em contexto, gateway e executor; evitar ciclo que exponha handles ou aceite provas reconstruídas de campos públicos. A primeira integração deve manter o caminho completo como fallback para todas as operações fora do trio, com testes que demonstrem essa distinção.

## Provas já implementadas neste recorte

`compact-revision-validation.mjs` agora consulta os índices exatos para ausência de header/página zero no start e página seguinte no advance. `compact-write-readset-v2.test.mjs` usa alterações legítimas via gateway para criar histórico append-only não referenciado e exige recusa no preparo; positivo cobre start/page/CAS/stage/publish sem duplicar histórico. Nenhum exercício de QA anteriormente bloqueado foi repetido.

Validação: **8/8 Node 22.23.5 PASS**, incluindo os três novos casos e cinco regressões de refresh (inclusive 129 membros), log `/tmp/posta-compact-write-readset-tests.log`, exit 0, 19345 ms. Lint passou. Não foi iniciada rodada geral duplicada; o requisito geral permanece pendente após as rodadas anteriores inconclusivas. Nenhum novo benchmark de fastpath foi feito porque a remoção dos full audits ainda não foi implementada.

## Limites de desempenho restantes

Correção documental em 2026-12-03: `campaign_approvals` é uma linha pequena, sem payload. A versão anterior atribuiu a ela incorretamente os blobs de `campaign_revisions.payload` e `entities.data`. Initial/publicação ainda consultam/capturam esses blobs; removê-los do caminho quente requer equivalência explícita, não omissão das provas. Stage/publish ainda têm SQL e triggers de escopo mais amplo, portanto permanecem em fallback.
