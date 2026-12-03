# Migração administrativa para o catálogo 0018 — decisão de 03/12/2026

Esta nota complementa as Stories 1.1 e 1.2. O catálogo com índices autenticados de identidade da revisão e estado de controle da fila muda o `indexCatalogHash`; não pode ser instalado silenciosamente em uma geração MAIN aberta. O plano selado atual alcança somente o destino 0013. Esta decisão não seleciona uma geração nova nem libera produção.

## Transições distintas

**Fonte V1 → MAIN V2 com schema 0018.** Um plano novo, versionado e selado deve declarar exatamente os schemas de origem suportados, DDL, auditorias, projeções, compilador e destino. O worker autentica o compromisso V1 e o journal, transforma apenas uma cópia em novo inode, reconstrói e audita os dados e índices, e emite uma gênese vinculada ao predecessor. O plano 0013 e seus bytes permanecem reconhecíveis para recuperação histórica.

**Fonte MAIN V2 → nova geração MAIN V2 com schema 0018.** A origem é autenticada pelo schema e catálogo antigos, inclusive head e journal avançados. A sucessão usa uma transição explícita, com substituição condicionada à seleção predecessora exata; não desativa a recusa atual de seleção existente nem reinterpreta V2 como V1. O catálogo e seu hash são reconstruídos na geração de destino com chave, escopo e definições correspondentes. O novo índice de `campaign_queue_control_state` afeta também fontes 0017.

Não é necessário executar as duas rotas em sequência. A rota necessária depende da origem efetivamente selecionada, que ainda exige inventário atual do host.

## Ordem e evidência exigidas

Fechar admissões e envio, conter escritores e reconciliar incertezas; autenticar o head atual; selar origem e cópia; transformar e auditar independentemente o destino; persistir os materiais; concluir handover e transições externas; instalar seleção protegida; executar cold-load e revalidar head e controles antes de admitir. O predecessor permanece íntegro como evidência, sem voltar automaticamente a escritor após retirada ou resultado incerto.

O handover deve vincular identidades físicas, head anterior, plano, schemas, catálogos, nova gênese, chaves e materiais. Repetição após resposta perdida reconcilia a mesma tentativa. A prova precisa cobrir equivalência de histórico, consentimento, sessões, pausa/cancelamento, contadores e operações idempotentes; origem V2 com journal avançado; perda de resposta e crash em cada fase; seleção concorrente ou antiga; troca de arquivo; e cold-load autenticado do destino. Sem essas provas, os fastpaths 0018 locais não autorizam implantação, ACK ou envio.

Componentes a revisar: `server/intake/main-checkpoint-v2-migration-plan.mjs`, `scripts/compile-main-checkpoint-migration-plan.mjs`, `scripts/main-checkpoint-administrative-worker.mjs`, `scripts/publish-main-checkpoint-migration.py`, materializer, provenance, loader e supervisor. O publisher atual recusa seleção existente; essa recusa deve ser preservada até existir o protocolo de sucessão.
