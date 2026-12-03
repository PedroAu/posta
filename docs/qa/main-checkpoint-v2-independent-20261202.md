# QA independente — primitivas de checkpoint V2

Data: 2026-12-02. Revisão limitada da biblioteca de captura/persistência/gateway. Nenhuma edição de produção por QA.

## Achados corrigidos

1. A reabertura aceitava nós e folhas com `tree` desconhecida: a auditoria anterior filtrava apenas árvores declaradas. Contraprova falhou antes da correção. Dados acrescentou inspeção global de todos os IDs de árvore nas três tabelas internas durante reconstrução; contraprovas de nó e folha órfãos agora passam.
2. Migração de tabela com 510 colunas TEXT, aceita pelo oráculo V1, falhava por excesso de argumentos na função de captura. Confirmado também em Node 22. Dados substituiu argumentos planos por células canônicas e junção hierárquica de BLOBs. A regressão agora migra, insere e atualiza 510 colunas com BLOBs, Unicode/NUL, NULL e inteiros, comparando a root incremental com reconstrução completa.
3. Parser V3 aceitava array de um hash em `integrityKeySha256` pela coerção de RegExp.test. Binding posterior recusava esse formato, portanto não se demonstrou bypass operacional. Dados adicionou validação explícita de string; contraprova passa.

## Evidência

- 41/41 testes em Node 22.23.5, container sem rede e repo somente leitura: 37 dirigidos originais + 4 contraprovas independentes. Log `/tmp/posta-qa-checkpoint-v2-directed-final.log`.
- Cobertura existente repetida: OLD/NEW, DELETE implícito de REPLACE com recursive_triggers, duplicatas/NULL/generated/BLOB, fanout e FK cascades, rollback de statement/savepoint, captura real do schema0010; root/efeito/journal em transação; perda de confirmação; SIGKILL antes do COMMIT e após commit local; reabertura e reconciliação sem segunda reserva.
- Contraprova independente adicional recusa reabertura sob outra instalação, store, geração, época, policy ou chave.
- Biome lint do novo teste: PASS.
- A primeira execução conjunta excedeu o limite local de 32 PIDs/threads do container, causando SIGABRT em dois workers do runner. Reexecução serial com `--test-concurrency=1` manteve o limite e passou os 41 testes. Não classificado como falha da implementação.

## Contratos e limites

A captura é instalada explicitamente dentro da transação de uma cópia que o chamador deve conter. Scope e gateway são capacidades privadas, com fence; deltas e árvores participam do rollback SQLite. Full scan físico permanece antes da reserva e na verificação do snapshot, evitando promover uma root persistida a prova de completude dos leitores ainda não portados. Esse fallback protege integridade, mas não cumpre AC9.

A preparação confirma o compromisso fonte V1 fornecido e produz árvore/lineage local; retorna `migrationLinkComplete:false` e `activationPermitted:false`. Não autentica nem publica sozinha a origem root-owned, tenant/selos completos, retirada da geração V1 ou seleção do anchor V3. Parser V3 é somente formato. Portanto **migração operacional V1→V2 não aprovada** neste recorte. Não existe aceite da agenda automática, envio ou desempenho.

Os hashes do handoff original foram comparados: os três arquivos alterados pelas correções foram `main-checkpoint-v2.mjs`, `main-checkpoint-v2-change-capture.mjs` e `main-checkpoint-v2-anchor.mjs`; demais diferenças posteriores precisam de nova associação. Snapshot atual: `main-checkpoint-v2-independent-20261202-hashes.json`. Trabalho novo de índices ordenados é recorte separado.
