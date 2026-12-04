# QA independente — módulo privado `unsubscribe.inspect` 0018

Story [1.2.1](../stories/1.2.1.story.md), checkpoint `f3c52be`, 04/12/2026. Escopo: módulo privado e dispatcher síncrono, sem seleção pelo contexto operacional. O [contrato V1](../architecture/ac9-unsubscribe-inspect-readset-v1-20261204.md) continua a referência; AC9 da Story 1.2 permanece aberto. Nenhum AWS, SQLite real, ingresso durável, ACK ou envio foi executado.

## Pareceres separados

| Gate | Veredito @qa | Fundamento |
| --- | --- | --- |
| Integrar os módulos **não selecionados** e seus testes na branch local | **GO/PASS condicionado ao escopo privado** | Schema0018, índices, projeção, intervalos e prova one-shot foram testados; o novo módulo não é chamado pelo contexto/rota pública. |
| Selecionar fastpath, substituir auditoria física integral ou declarar AC1–5 aceitos | **BLOCK** | Falta integração com duas transações reais ao redor de `observeHead`, comparação de head completo, sessão FD6/fence nas fronteiras, tradução 503, fallback 0017 com duas auditorias e regressão FD7. |
| Aceitar AC9, descadastro durável ou envio | **BLOCK** | Não há baseline representativa, persistência de intenção ou evidência operacional. |

## Verificações e contraprovas

- `rg` das referências em `server/`, `scripts/` e `src/` encontrou apenas a importação fixa `main-checkpoint-v2-gateway.mjs` ↔ `operational-unsubscribe-readset.mjs`; `executeOperationalPublicTokenLookup` ainda chama `inspectFreshnessJournal` e `inspectPublicTokenInSnapshot`. A importação não seleciona o fastpath nem altera resposta pública. Não há escrita, concessão de grant, ACK ou envio no módulo novo.
- No target0018, a prova usa o gateway original e cinco índices pinados. As linhas físicas e contagens são verificadas por `pageMainCheckpointV2ReadSet`; o consumidor exige root global/índice/primário estáveis, `cardinality` igual à soma de `item.count`, cursores encadeados e terminal de intervalo. A função privada falha em 503 para schema/índice/prova divergentes; source0017 retorna apenas marcador `undefined`, sem executar fallback por conta própria.
- A projeção reproduz a SQL pinada para job legado, tenant estrangeiro, modo não permitido, staged, binding/staging NULL ou ausente, materialização, cancelamento de intenção versus controle e multiplicidade do LEFT JOIN. `item.count=2` causa ambiguidade; 128+1 itens exigem duas páginas. EXISTS/NOT EXISTS são booleanos, sem multiplicar resultados. Vetores NULL/129 do autor usam avaliador/fixture sintéticos porque o schema0018 restringe duplicatas; não são uma prova de 129 linhas reais do índice secreto.
- A prova WeakMap é consumida no `finish` ou `close`; pedido/anchor trocado, fence revogado e root modificada falham. Contraprova de arquitetura com alteração física de `jobs.html` e triggers restaurados manteve root antigo, mas o gateway recusou a linha divergente. Schema extra e índice autenticado removido falharam sem fallback. A comparação de duas fases **ainda é uma chamada direta da fixture**; não há `observeHead` real entre elas.
- O resultado público do `finish` contém só `{found:boolean}`. Request/transcrição permanecem em memória privada; o módulo não escreve token/PII em log ou FD7. A prova pública de origem e a normalização HTTP 503 dependem do contexto futuro.

## Ensaios reproduzidos

| Ensaio | Resultado | Limite |
| --- | --- | --- |
| `tests/operational-unsubscribe-readset.test.mjs` em Docker Linux Node 22, rede desligada | **8/8 PASS** | Inclui gateway0018 e projeção/páginas sintéticas; não seleciona contexto. |
| Quatro contraprovas de arquitetura do commit `aa985c2`, reproduzidas em Docker Linux Node 22 | **4/4 PASS** | One-shot, drift físico, schema/índice e tenant; módulo ainda privado. |
| `npm run lint`, `npm run typecheck`, `npm run build` no checkpoint | **PASS**; lint com seis infos e zero erros | Gates estáticos/empacotamento. O autor registrou `npm test` 2.196 PASS, 102 skips, zero falhas; QA não repetiu a suíte completa após reproduzir as 12 provas focadas. |
| `git diff --check 95882c9..f3c52be` | **PASS** | O diff anterior desde `f0565cc` inclui espaços de hard break do Markdown da story criada por @po; não são alterações do commit de código. |

## Necessário antes da seleção

O executor deve chamar a prova em transação sob contexto main real, manter `domainBusy`, validar modo normal/sessão FD6/fence, encerrar a transação, observar o head remoto e abrir nova transação para revalidar **version, position, commitment e snapshot**, schema/catálogo e todas as páginas. Deve fechar a prova em todos os erros, retornar 503 sem fallback target0018, conservar exatamente duas auditorias integrais em source0017/V1 e demonstrar regressão de GET/FD7 com UNKNOWN, revogação e concorrência. QA deve comparar o resultado da implementação com a SQL original e medir AC9 separadamente em topologia representativa.

**Limite do parecer:** GO apenas para integrar código inerte e testável; nenhuma seleção, aceite funcional ou autorização externa decorre desta revisão.
