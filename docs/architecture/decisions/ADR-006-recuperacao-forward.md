# ADR-006 — Recuperação exclusivamente por correção forward

- **Data:** 2026-11-03
- **Estado:** decisão arquitetural para o escopo da Story 1.1; implementação e evidências sujeitas a QA
- **Decisão de produto:** o proprietário escolheu explicitamente recuperação somente por correção forward, em resposta à impossibilidade até então demonstrada de conter a release anterior com segurança.
- **Fontes:** [Story 1.1](../../stories/1.1.story.md), [ADR-003](ADR-003-rollback-aprovacoes.md), [ADR-004](ADR-004-confinamento-rollback.md), [ADR-005](ADR-005-contencao-real-release.md), [ensaio de restauração](../../qa/story-1.1-rollback-integrated-20261103.md), [canário ampliado](../../qa/story-1.1-timer-guard-diagnostic-20261103.md) e [QA da fundação](../../qa/gates/0.1-migracoes-versionadas-e-preflight-operacional-por-cli.yml).

## Contexto e decisão

O histórico de aprovação é produzido no schema `0002`; seu `down` físico com histórico não oferece o acesso preservado exigido. A release antiga executa escritas na inicialização e arma worker; os canários não comprovaram contenção suficiente para iniciá-la. A alternativa de interceptação instrumenta o runtime e não comprova execução original sem efeitos. A escolha humana elimina a necessidade de executar aquela release para a Story 1.1, sem transformar os testes anteriores em prova de rollback.

Em incidente após `0002`, manter schema, ledger e histórico na versão efetivamente aplicada e recuperar a aplicação por **uma correção forward compatível**, depois de contenção e validação em cópia. Jamais alterar checksum do ledger para fazer uma migration antiga parecer outra, remover histórico para viabilizar `down` ou iniciar a release anterior contra o banco como parte deste procedimento. A recusa de `down` com histórico segue sendo comportamento seguro; não é, por si, uma recuperação concluída.

Esta ADR substitui **somente** a exigência de demonstrar retorno à release anterior na ADR-003 e no critério da Story 1.1, sujeita à reconciliação pelo PO. Permanecem válidos os requisitos de preservação, leitura autenticada, contenção, evidência e recuperação em cópia. ADR-004/005 continuam registrando os resultados e limitações de contenção; não se tornam PASS. O `down` físico vazio permanece sujeito às condições e testes próprios da ADR-003.

## Procedimento de referência — fail closed

1. Identificar e registrar versão/hash do executável, catálogo de migrations, ledger/checksums e estado conhecido do incidente, sem registrar segredos ou lista de destinatários. Se identidade, versão ou histórico não puderem ser determinados, manter contenção e não executar correção mutável.
2. Suspender scheduler e worker, bloquear ingressos mutáveis e transmissão por controles verificáveis, fechar os gates administrativos e impedir processos concorrentes de escrita, inclusive renomeação/substituição do SQLite e de seus diretórios conforme o gate 0.1. Verificar efetivamente a contenção; valores de configuração, isoladamente, não provam que processo antigo ou chamada já iniciada parou.
3. Drenar quando possível e registrar a fronteira de chamadas em voo. Um resultado incerto após aceitação potencial pelo provedor deve permanecer incerto para reconciliação explícita, sem repetição automática. Não declarar cancelado ou entregue sem evidência. Qualquer falha de contenção ou de identificação de chamadas mantém o sistema em manutenção.
4. Antes de mutação, produzir backup SQLite consistente sob exclusão adequada e manifesto privado com origem/destino, UTC, tamanho, SHA-256, versão, integridade e contagens essenciais; validar bytes e manifesto. Falha interrompe a operação. Preservar o backup e impedir substituição concorrente durante o procedimento.
5. Restaurar uma cópia isolada; verificar hash, `PRAGMA integrity_check`, chaves, ledger/checksums, schema e igualdade dos dados protegidos, inclusive campanhas, drafts, contatos, jobs, supressões, eventos, revisões, membros, aprovações e vínculos. Usar o leitor autenticado em modo somente leitura sobre a restauração; verificar escopo do tenant e ausência de segredos em saída/logs.
6. Construir correção forward com origem e hash identificáveis e plano de compatibilidade. Se houver migration nova, ela deve ser aditiva/versionada e ter contrato e testes próprios; não alterar bytes ou checksum de migrations já aplicadas. Exercitar em cópia, com gates fechados, inclusive falhas parciais, reinício, integridade, preservação dos grupos protegidos e ausência de transmissão por adaptador controlado.
7. Reconciliar o estado de jobs e aprovações: verificar finalidade/janela, versão e audiência, consentimento/supressões e resultados incertos. Uma aprovação vencida ou invalidada não é reativada pelo procedimento. Verificar testes de regressão, lint, typecheck, suíte e build sobre os bytes finais. Toda falha mantém manutenção e registra a ação de recuperação isolada.
8. Registrar evidência datada, hash dos artefatos, resultados, limitações e responsável pela decisão. A conclusão local da story não é autorização para implantar, mutar banco operacional, habilitar gates, chamar provedor ou enviar. Cada ação operacional continua exigindo autorização específica já estabelecida e uma nova conferência do estado real.

Não existe transação única envolvendo banco, sistema de arquivos e processos. Falha em qualquer etapa deve preservar os artefatos de diagnóstico e o último backup íntegro, manter contenção e exigir reconciliação antes de nova tentativa. A correção forward pode ser inviável para um incidente concreto: nesse caso, recuperação isolada a partir de backup adequado e decisão operacional específica substituem a suposição de sucesso.

## Critérios e evidência para Story 1.1

**Rechecagem local de 14/12/2026.** A tabela abaixo registra a avaliação original. O [novo ensaio de recuperação](../../qa/story-1-1-local-acceptance-20261214.md#recuperação-por-correção-forward) usa os bytes de `0002` identificados nesta ADR pelo SHA-256 iniciado em `2088ec2d`. Na cópia restaurada, a falha parcial, a correção versionada e a reabertura conservaram o vínculo do job com a aprovação. A auditoria autenticada e a aplicação em manutenção foram verificadas depois do reinício. A [evidência atual](../../qa/story-1-1-local-acceptance-20261214.json) distingue os testes do requisito de contenção de processos e restauração no host real, que permanece aberto.

| Critério | Evidência exigida | Estado conhecido |
| --- | --- | --- |
| Backup e manifesto | Backup `0002` consistente, SHA, integridade, ledger e contagens; restauração em cópia com comparação integral de dados e histórico | Ensaio sintético integrado relatado em `story-1.1-rollback-integrated-20261103.md`; seu hash da migration `0002` difere dos bytes atuais. Reexecutar nos bytes finais. |
| Leitor | Leitor autenticado no banco restaurado, somente leitura, tenant correto, rejeição de sessão expirada/tenant estrangeiro e escrita recusada | Exercitado no ensaio sintético citado; repetir com o backup dos bytes finais. |
| Contenção e incerteza | Testes negativos de scheduler/worker, ingressos, gates, adaptador simulado e chamada em voo, com ausência de retry automático de resultado incerto | Parcial: há testes de fila e canários, mas não há prova integrada deste procedimento forward. |
| Correção forward | Ensaio de correção compatível em fixture representativa, incluindo falha parcial, reinício, comparação antes/depois e ledger inalterado ou nova versão legítima | Não demonstrado integralmente; definir caso de falha/correção e executar sem adulterar histórico. |
| Quality gates | Lint, typecheck, testes e build nos bytes finais; revisão arquitetural e QA independentes com rastreabilidade AC | Última auditoria local reportou 127 testes; novas alterações invalidam resultados anteriores se modificarem bytes. Reexecutar no encerramento. |
| Comunicação | Registro claro do modo forward-only, decisão humana, limites de backup/contensão e pré-requisitos para qualquer execução operacional | Esta ADR registra a decisão; story, procedimento e evidência de QA precisam ser reconciliados. |

O hash de `server/migrations/0002-campaign-approval.mjs` observado ao redigir é `2088ec2df16c73d4b51ff7afed61efae82b8c90dec0f4debdada9f057c14084f`; o ensaio integrado anterior declara `994e0af0a624eee20b6c403b7e50c5952a22b26fc0513a514ee754f129da2c67`. A discrepância exige reexecução, não edição silenciosa do checksum. O gate `CONCERNS` da Story 0.1 mantém a exigência operacional de quiescência de arquivo/diretório.

## Consequências

- A recuperação deixa de prometer retorno ao binário anterior; preserva o histórico `0002` e exige uma versão corrigida compatível.
- Um conserto forward não é necessariamente instantâneo; é preciso identificá-lo e testá-lo antes de retomar. RTO/RPO não foram medidos nem garantidos.
- A restauração em fixture não demonstra capacidade de restaurar produção, entregabilidade, ausência de perda em um incidente ou disponibilidade real.
- Esta decisão não aprova código, story, release, migração operacional, despesa ou envio; o QA deve avaliar a evidência efetiva e seus hashes.
