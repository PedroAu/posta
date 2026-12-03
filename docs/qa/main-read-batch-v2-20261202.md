# Leitura autenticada em lote V2 — 02/12/2026

Recorte de implementação do @data-engineer, sujeito a revisão independente. Não concede admissão operacional nem aceite AC9.

## Implementação

`withMainReadBatch(capability, receipt, input)` aceita somente o dispatch fixo `schedule-materialization`, argumentos plain-data e a guarda adicional da operação. Não aceita callback produtor de dados, SQL ou handle de banco. O handler fixo recebe o handle privado do gateway e um token original, ligado por WeakMap ao lote ativo. O token é revogado em `finally`; leitores retidos deixam de funcionar. `prepare` e `apply` usam lotes separados, com nova autenticação em cada entrada.

A fotografia de raízes é reconstruída e comparada ao receipt do head autenticado antes e depois do lote. Cada prova mantém fence, transação ativa, contador de alterações locais e versão SQLite. As consultas de índice e folha continuam autenticadas; somente a reconstrução repetida da mesma fotografia foi eliminada. Início, conclusão e aborto de mutation pelo gateway são recusados dentro do lote. O guard fornecido pelo domínio é adicional; nunca substitui a guarda privada do gateway.

`total_changes()` é local à conexão. `PRAGMA data_version` detecta commits externos entre fotografias visíveis, mas permanece constante durante uma transação de leitura WAL que conserva sua fotografia anterior. Teste com duas conexões confirma essa limitação. Esses indicadores não substituem a posse exclusiva, o fence do supervisor ou a auditoria física. O caminho é síncrono, sem yield/await dentro do lote; a segurança contra outro writer privilegiado continua dependendo das fronteiras operacionais existentes.

`assertMainCheckpointV2GatewayDatabase(cap, db)` fornece somente validação de pareamento para o auditor compacto; não devolve banco ou chave. O ciclo de imports gateway/handler usa funções apenas após inicialização dos módulos, sem registro mutável de handlers.

O campo interno de contexto dos cursores passou de `binding` para `queryContext`, com corpo de cursor versão 3 e recusa de versão anterior, inclusive com MAC correto. Isso permite empacotar o runtime sob a política existente, sem alterar a lista de identificadores proibidos. Árvores, páginas e checkpoint continuam na versão 2. Cursores anteriores precisam ser reiniciados; não há fallback de parsing.

## Verificação

- Node 22.23.5 em container sem rede: **23/23 PASS**, incluindo 4 testes novos de lote, 4 de domínio, 6 de contadores, 5 de índice e 4 QA de índice. Nenhuma asserção QA foi removida. O arquivo QA de índice sofreu apenas a substituição mecânica do nome do contexto.
- Empacotador real: **19/19 PASS**, com a política restritiva inalterada.
- `npm run lint`: PASS. `npm run typecheck`: PASS.
- `npm test`: em execução no registro inicial, sessão 27693, log `/tmp/posta-read-batch-full.log`; resultado final deve ser anexado antes de considerar o gate geral concluído.

Comando dirigido:

```sh
docker run --rm --network none --pids-limit 128 --memory 3g --mount "type=bind,src=$PWD,dst=/workspace,readonly" --workdir /workspace node:22.23.5-bookworm node --test tests/main-read-batch-v2.test.mjs tests/schedule-materialization-v2.test.mjs tests/campaign-queue-counters.test.mjs tests/ordered-index-v2.test.mjs tests/qa-ordered-index-v2.test.mjs
```

## Medição diagnóstica

Mesmo script e argumentos antes/depois: `node tests/bench/schedule-v2-workload.mjs 3 129`, Node 22.23.5. SHA256 do script: `b88010ebd30259c099731076637fae8909b7130bf87e20d62b7223ac2e4a94ff`. Fixtures sintéticas reconstruídas em cada execução com a mesma cardinalidade e regras, não cópias byte a byte: IDs/tempos variam. Pré compartilhava host com testes paralelos; pós executou após sua conclusão. Portanto não é comparação controlada de SLA nem estimativa estatística de p95 de produção.

| Fase (129 destinatários) | Antes, ms | Depois, ms |
| --- | ---: | ---: |
| Primeiro lote128: prepare | 6359.145 | 735.294 |
| Primeiro lote128: apply | 6336.926 | 967.661 |
| Primeiro lote128: finish/delta | 4775.128 | 4622.576 |
| Primeiro lote128: atraso observado event-loop | 17493.132 | 6346.490 |
| Último lote1: atraso observado event-loop | 624.068 | 172.581 |
| Publicação: prepare | 196.698 | 30.560 |
| Publicação: apply | 217.242 | 32.624 |
| Publicação: finish/delta | 60.778 | 52.147 |
| Publicação: atraso observado event-loop | 497.214 | 130.287 |

Resultados brutos preservados nos JSONL adjacentes. No conjunto3 o atraso inicial passou de910.392ms para298.008ms e publicação506.876ms para141.890ms. Ambos terminaram com exatamente a cardinalidade esperada de jobs visíveis.

## Limites e próximo passo

O lote128 ainda bloqueia por segundos, sobretudo no consumo de deltas. A aprovação monolítica e o full-readset permanecem O(N). O ensaio não inclui RPC de autoridade, auditoria integral do readset, concorrência HTTP de sessão/descadastro/webhook/controle nem 10k/15k. Não afirma prontidão para envio ou AC9. Projeção compacta, otimização de deltas com provas equivalentes e ensaio operacional completo permanecem pendentes. Nenhuma ação AWS, envio, alteração de implantação ou exercício QA previamente interrompido foi executado neste recorte.
