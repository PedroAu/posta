# Revalidação formal PO — Story 1.1.1

Data: 2026-12-03. Base: `ca73ff9`. **GO local, 9/10 (90%) — Draft → Ready para iniciar implementação.** Não é aceite funcional, Done, prova de custódia independente, implantação ou autorização de ACK/envio. [Registro estruturado e hashes](../../.ai/story-1.1.1-revalidation-20261203.json).

O [NO-GO anterior](story-1.1.1-formal-po-20261203.md), sobre `9928e27`, permanece como histórico correto dos insumos daquela rodada. O mesmo @po autor do draft executou a revalidação; ela não é QA independente. A coordenação informou **PASS documental de B1 wire** após `ca73ff9`. Esse relato está atribuído: não existe parecer separado versionado desse QA na base examinada e não se afirma execução dos ensaios de implementação.

## O que mudou desde o NO-GO

O [contrato local](../architecture/contrato-local-continuidade-witness-story-1.1.1.md), integrado por `184f966`, `85b2438` e `ca73ff9`, passou a definir schema, bytes, invariantes, interfaces, envelopes assinados e ordenação. As frases do adendo que ainda pedem nova revisão/PO descrevem seu estado de proposta anterior a esta decisão; o aceite de início é registrado nesta revalidação sobre o hash exato, sem reescrever retrospectivamente o adendo.

| Finding anterior | Evidência examinada | Decisão de readiness | O que continua obrigatório no aceite final |
| --- | --- | --- | --- |
| B1 — contrato executável incompleto | §§2.1–2.3: anchor/head/nove namespaces, campos/tipos/bytes e vínculos completos; §3: reserve/confirm/revoke/status, source artifacts, envelope Ed25519, pins, desafios, prazos e begin/finish opacos; vetores positivos/negativos. | Resolvido como lacuna documental para implementar o piloto. QA B1 wire informado pela coordenação; vetor e seis pins rechecados pelo PO. | Implementar parsers/engine/adapters/composição; executar matriz de mutações, assinaturas, replay, CAS, restore e regressões. |
| B2 — composição tentativa/fence indefinida | §4: árbitro existente/flock cooperativo, mesmo lock físico, ordem lock → ledger → origem → DO → ledger, guard/posse, selagem em erro, PENDING durável, novo owner/scope com predecessor e término de I/O antes de adoção; §5: interleavings e testes entre processos. | Especificado suficientemente para iniciar implementação local. Não exige teste de uma composição ainda não implementada para permitir escrevê-la. | Demonstrar exclusão, perda de guard, Promise/child em voo, SIGKILL/reabertura, recuperação e efeitos únicos entre processos. A aquisição de flock isolada não comprova fim do I/O DO. |

Não há outro bloqueio crítico de especificação identificado nesta revalidação. Encontrar incompatibilidade ao implementar exige revisão do contrato, não relaxamento silencioso. O escopo continua uma instalação por domínio e identidades sintéticas; não inclui sucessão operacional de encarnação ou novo tipo FD6.

## Workflow formal e checklist

Reaplicadas as etapas 0–12 de `validate-next-story.md` e o checklist PO master brownfield/sem UI. Core config, task, template e checklist instalados foram conferidos por hash; a execução manual mantém a exceção documentada da ADR-001 para runners legados ausentes. Insumos monolíticos, mães e limites de produto foram comparados com a base atual. Nenhuma evidência antiga de teste da aplicação foi promovida a PASS novo.

| Etapas | Resultado atual |
| --- | --- |
| 0: configuração e fontes | PASS — base, contrato, PRD, arquitetura, mães e hashes pinados no JSON. |
| 1/1.1: template e agentes | PASS — seções presentes; @dev distinto de @architect; @qa permanece independente; sem placeholder de template. |
| 2: árvore/caminhos | PASS — módulos/arquivos de teste propostos explícitos; seis fontes de reuso conferidas; nenhum módulo novo fingido como existente. |
| 3: UI | N/A — piloto backend/CLI. |
| 4/5: ACs e testes | PASS de planejamento — §5 mapeia oráculos/arquivos aos ACs. Execução dos testes pertence ao desenvolvimento e ao aceite final. |
| 6/7: segurança e sequência | PASS — isolamento/factories/gates falsos, contrato puro antes de adapter/integração; prova operacional separada. |
| 8/8.1: CodeRabbit/inteligência | Skip CodeRabbit conforme config, revisão manual preservada; sem alegação de detecção automatizada de duplicatas. |
| 9: anti-alucinação | PASS — contrato deriva ADR-020/018 e PRD; não declara custódia, serviço ou fonte de relógio produtivos. |
| 10: prontidão dev | PASS local — B1/B2 especificados; permanecem tarefas de implementação e prova, não requisitos arquiteturais em branco. |
| 11/12: relatório/lifecycle | PASS — novo JSON/parecer; pré-condição Draft conferida; changelog 0.1.3 e índice atualizados para Ready; sem Done. |

Checklist master: setup local e contexto brownfield suficientes; modelo de armazenamento/serviço local definido antes do uso; dependências externas excluídas do piloto; UI/greenfield/deploy/canary N/A; responsabilidades separadas; ordem de dependências sem circularidade; recuperação forward/isolamento e riscos documentados; escopo ligado ao MVP; documentação e handoff dev suficientes; operação futura e monitoramento separados. Backup/restauração de dados reais, treinamento de usuários, analytics e infraestrutura externa não são itens marcados implementados.

## Rastreabilidade e limites de escopo

- AC1/2 → schema/plans/CAS do contrato §§2–3; FR-034, NFR-003 e CON-006/007.
- AC3/4 → observação/reconciliação/restore e oráculos §§3/5; FR-035, NFR-008, CR-008.
- AC5 → latch de revogação e exclusão cooperativa §4; NFR-002 e proteção de FR-017/020/Story 1.1 AC5.
- AC6 → fronteiras privadas, assinaturas, produção recusada e gates falsos §§1–3/6; NFR-015, CR-004/005, CON-001/002/003.
- AC7 → regressões, hashes e gates §5; NFR-013/016. Nenhum AC funcional foi executado nesta decisão.

O índice muda somente o estado da filha. Story 1.1 continua InProgress e 0.2 Draft/NO-GO. SourceCut/ReplayCoverage, remoção da barreira, ingresso produtivo, ACK, envio e integração FD6 produtiva continuam fora deste GO. Conta, custódia, poderes de recuperação/repin e orçamento continuam pendentes para a prova operacional separada; não bloqueiam o trabalho sintético já especificado.

## Evidência desta rodada e score

Foram conferidos os bytes do vetor documental de observação: request digest, resposta de 868 bytes, response digest, digest dos bytes assinados, pin SPKI e assinatura Ed25519. Os seis SHA-256 de fontes reutilizadas da tabela normativa coincidem com a base. Isso valida o exemplo documental; **não executa begin/finish nem prova o runtime candidato**. Links locais, JSON, hashes dos insumos/story ajustada, checklist e comparação completa com `ca73ff9` foram verificados.

Score: dez dimensões de um ponto explicitadas no JSON. Nove completas: rastreabilidade, escopo, ownership, template, estratégia/oráculos de testes, riscos/compatibilidade, schema/codificação, interfaces e especificação do fence local. Registro independente completo versionado de revisão recebe zero: há relato de PASS B1 wire da coordenação, mas não um parecer separado de todo o contrato. Essa limitação documental é registrada como melhoria C1 e motiva QA independente desta transição; não transforma ausência de testes de implementação em bloqueio de início. Total **9/10**, confiança alta na prontidão documental, operação não comprovada.

Lint, typecheck, suíte da aplicação e build não foram executados nesta revalidação de documentação. Permanecem obrigatórios para a conclusão do código e publicação conforme ADR-001; não são usados como evidência de GO nem como precondição artificial para iniciar a implementação.

## Handoff e critérios que não foram dispensados

@dev pode iniciar o piloto local na ordem contrato/engine → adapter sintético → composição → ensaios. @architect mantém o quality gate; solicitar @qa independente desta revalidação e, depois, dos resultados de implementação. Antes de concluir a filha: cumprir todos os sete ACs, executar provas reais locais multiprocessos e matriz restore/revogação, gates separados, regressões Workerd/lock/árbitro e registrar hashes/resultados. Descoberta de incompatibilidade volta para revisão; nenhum resultado local abre gates externos ou autoriza marcar Done automaticamente.
