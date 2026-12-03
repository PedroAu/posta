# QA independente — batch autenticado 0016 — 2026-12-03

## Resultado

Nenhum defeito funcional confirmado. A rodada operacional do implementador foi repetida sobre a guarda final de IDs/tokens e passou **1/1 Node22**; a contraprova própria de domínio passou **1/1 Node22**, com Biome PASS. São duas execuções separadas, não uma suíte única de dois casos. Não houve benchmark nem suíte geral. **AC9 e release final permanecem pendentes.**

## Snapshot

Os doze arquivos do manifesto `stage-batch-fastpath-v2-20261203.sha256` coincidiram antes e depois da revisão, incluindo domínio, gateway, executor, schema compilado e fixture operacional. O manifesto próprio `stage-batch-independent-20261203-hashes.json` guarda snapshots e logs.

O contexto geral `operational-main-coordinator-context-engine.mjs`, capturado adicionalmente, mudou durante a rodada por implementação paralela de controles de fila. Desenvolvimento informou que os blocos batch/compacto não foram alterados. Esse arquivo completo não é declarado estável nem aprovado como release pelos testes desta rodada; um gate convergido posterior deve usar os bytes finais do grafo. Não se promove o hash atual do contexto como se tivesse permanecido fixo durante todo o ensaio.

## Contrato revisado

A decisão original seleciona batch somente com compact/schema0016 compatíveis. Initial e publish continuam integrais. O compilador valida migrations até 0016 e fixa o catálogo das dez tabelas escritas, incluindo triggers/índices/FKs; o runtime usa o artefato estático. A pinagem geral de schema/captura continua obrigatória e protege o cache da verificação. O teste de catálogo do implementador cobre fixture parcial e trigger adicional; não se amplia o pin automaticamente para migrations futuras.

IDs/tokens são gerados pela decisão privada antes das provas de ausência, persistem nessa decisão e são comparados à página de membros. A guarda final rejeita repetição de IDs ou tokens dentro do próprio lote. As consultas autenticadas cobrem singleton ausente, staging/materialização/contadores, PK e identidade de jobs, HMAC de token, bindings, contato/época/supressão e parent de revisão. O parent `campaign_revisions` é conferido fisicamente antes e depois da reserva; essa leitura ainda carrega payload proporcional ao público e impede declarar custo independente da audiência.

O writer aceita apenas oito SQL fixos: scope, staged binding, job, consentimento, aprovação, progresso do header, certificado e fechamento do scope. Cada statement exige uma alteração. O modelo prevê todos os efeitos OLD/NEW, inclusive contadores e quota sem mudança, e o gateway compara a captura normal com esse modelo antes da raiz/journal. O modelo e a conclusão não substituem os scopes privados, fences e prova repetida após reserve/observe.

## Execuções

**Operacional existente, executado novamente por QA:**

`node --test --test-concurrency=1 --test-name-pattern='full 0016 batch' tests/stage-batch-fastpath-v2.test.mjs` em Docker `node:22.23.5-bookworm`, rede none, montagem somente leitura e pids32.

Log `/tmp/posta-qa-batch0016-operational.log`: **1/1 PASS**, 207,96s. Prova física da revisão antes/depois de reserve; zero integrity_check no batch; confirmação perdida fecha sessão antiga; recovery-only não reserva de novo; publish preserva auditoria integral. Resultado final: 129 jobs, tokens e bindings únicos, quota129, head/journal7 e scope vazio. O tempo inclui construção e reabertura da fixture, auditorias e recovery; não é medição de latência operacional.

**Teste próprio:** `tests/qa-stage-batch-decision-v2.test.mjs`.

Constrói schema completo pelas migrations até0016 e uma fixture de domínio/gateway com129 destinatários. Após128 preparados, repete o readset da mesma decisão em duas transações de leitura: oracle e bytes de IDs/tokens permanecem iguais. Aplica o writer e compara a linha física do novo job aos bytes previstos antes da escrita. A captura normal passa pelo oracle interno; o teste não acessa seu ledger. Raiz incremental e reconstrução integral concordam, assim como a auditoria independente dos contadores.

Rollback externo após finalização remove o último job e restaura a raiz anterior; a decisão consumida é recusada em nova prova/aplicação. Uma decisão nova cria somente o lote pendente, com identidade nova, mantém a invisibilidade até publish e termina com129 tokens únicos e quota129. Essa regeneração ocorre numa fixture sem reserva remota; não autoriza regenerar material após resultado operacional incerto, coberto separadamente pelo teste anterior.

Log `/tmp/posta-qa-batch0016-decision.log`: **1/1 PASS**, 22,11s. Biome do arquivo próprio PASS. A primeira tentativa havia parado no carregamento por caminho incorreto de import na fixture QA; corrigido somente no teste antes da execução válida. Nenhuma falha de produção foi identificada.

## Limites e File List

Nenhuma produção foi editada por QA, nenhum recurso AWS/envio foi usado e não se repetiu ou adaptou a ação de QA anteriormente bloqueada. O teste próprio compara dados de negócio normais e usa rollback transacional; não lê/adultera ledger de captura. Os testes usam autoridades/supervisor sintéticos e não demonstram IAM, supervisão systemd sob carga ou prontidão real. O payload integral da revisão e auditorias de initial/publish continuam limitações explícitas. Gates finais de release e benchmark aguardam convergência do contexto/controles.

- `tests/qa-stage-batch-decision-v2.test.mjs`
- `docs/qa/stage-batch-independent-20261203.md`
- `docs/qa/stage-batch-independent-20261203-hashes.json`
