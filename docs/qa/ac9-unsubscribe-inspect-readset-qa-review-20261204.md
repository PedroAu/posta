# QA independente — contrato do readset `intake.unsubscribe.inspect`

Story [1.2](../stories/1.2.story.md), contrato [V1](../architecture/ac9-unsubscribe-inspect-readset-v1-20261204.md) no commit `04f2bfd`, 04/12/2026. Revisão de desenho e fontes existentes; nenhuma implementação do novo readset, AWS, SQLite real, ingresso durável ou envio.

## Pareceres separados

| Gate | Parecer @qa | Limite |
| --- | --- | --- |
| @po revalidar `Ready` **somente para implementar localmente** o `intake.unsubscribe.inspect` de leitura | **GO documental** | Contrato, schema, dependências, fallback e oráculos estão definidos para essa fatia. A Story 1.2 como um todo permanece `Draft`; @po decide o lifecycle. |
| Substituir a auditoria física integral no runtime | **BLOCK** | Não há dispatcher/prova/cliente implementado nem equivalência adversarial nas duas fases. |
| Aceitar AC9, ingresso de descadastro, ACK ou envio | **BLOCK** | A fixture e o contrato não demonstram responsividade em carga representativa, persistência da intenção ou operação produtiva. |

## Fontes e comportamento conferidos

- O pin target0018 é `73448b5fa1f7817f11bb7e3cf4f335429775e4da535b9c798aeea03ec942e4af`; source0017 é `6176f4d931ee3bfd62abcd97ca979554c06a21456e7fe5b012ddea116c08bf29`. O helper calcula o hash do catálogo de negócio; os cinco índices declarados no contrato existem uma vez em `readset-index-catalogue-v2.mjs`. Os cinco hashes SHA-256 das fontes publicados no contrato coincidem com o checkout.
- A consulta atual seleciona `id,tenant,token` da view, filtra token e modos `smtp/ses/ses-test`, aplica `LIMIT 2`, rejeita duas ocorrências e só depois compara tenant com o anchor. A view usa LEFT JOIN de job→binding→staging, EXISTS de materialização e NOT EXISTS de `cancel` da intenção. `campaign_queue_control_state` só altera o status projetado, que a consulta não seleciona nem filtra; a redução específica dessa dependência é coerente. Cancelamento de controle não pode ser confundido com `cancel` da intenção.
- O contrato corrige o caso `j.id`/`b.intent_id` NULL: igualdade SQL não encontra binding/staging; uma busca por prefixo NULL no índice produziria semântica errada. Preserva multiplicidade de linhas da view e `item.count` do multiset, enquanto EXISTS/NOT EXISTS permanecem booleanos. Campos, afinidade ou encoding sem correspondência exata devem fechar com 503.
- `pageMainCheckpointV2ReadSet` autentica índice, folha primária e linha física por página, mas `complete` é falso numa continuação mesmo quando a última página esgota o intervalo. O contrato exige início sem cursor, encadeamento de todos os cursores, roots/cardinalidade/continuidade por página e terminal `rangeExhausted` com `nextCursor=null`; página final isolada não prova ausência nem unicidade.
- `executeOperationalPublicTokenLookup` hoje faz duas transações separadas por `observeHead` e mantém `domainBusy`/sessão FD6. O novo desenho recria toda a prova depois do await, compara head/schema/catálogo/transcrição e conserva o caminho integral apenas para source0017/V1 conhecidos. Falha de prova no target0018 é 503, nunca `{found:false}` ou fallback.

## Ensaios desta revisão

- `node --test tests/qa-main-readset-v2.test.mjs tests/main-checkpoint-v2-readset.test.mjs`: **8/8 PASS**. Inclui página terminal sem prova de conjunto completo, NULL, multiplicidade, token secreto, linha física e invalidação de continuação por mudança de contagem.
- `tests/operational-public-unsubscribe-read.test.mjs` no Docker Linux `node:22.23.5-bookworm`, sem rede e com código/dependências montados somente para leitura: **2/2 PASS**. Exercita GET público, token ausente/estrangeiro, modo local, ambiguidade e revogação. O primeiro comando Docker sem montar dependências falhou ao resolver `express`; a repetição com dependências montadas passou. Esses testes cobrem o fluxo atual, **não** o fastpath futuro.
- `git diff --check`, links locais do contrato e hashes de cinco fontes: PASS. Nenhuma suíte completa foi repetida nesta revisão apenas documental; os gates completos anteriores pertencem aos bytes então testados.

## Oráculos obrigatórios antes de trocar o caminho

Testar equivalência com a SQL da view pinada em target0018 para ausente/local/estrangeiro, modo permitido/local, job legado, NULL, binding e staging ausentes/presentes, published/building/blocked, materialização ausente/divergente, `cancel` da intenção versus controle e multiplicidade da view. Onde constraints do schema impedirem o vetor, testar avaliador puro e recusa de drift sem afrouxar o pin. Provar 128/129 itens, cursor repetido/trocado, página terminal isolada, `item.count`, linha física divergente, root/schema/catálogo/fence/sessão alterados entre fases e `observeHead` UNKNOWN. Confirmar fallback integral para source0017 e 503 para falha de prova target0018; sem token/PII em FD7/log, sem intenção persistida, ACK ou grant. Comparar depois com baseline AC9 na mesma topologia e sondas concorrentes implementadas.

**Resultado:** GO para iniciar a implementação local após decisão @po; BLOCK para seleção, substituição da auditoria, aceite AC9 ou operação real.
