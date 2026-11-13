# Story 1.1 — Pré-revisão arquitetural independente

**Data:** 2026-11-03  
**Estado:** implementação em andamento; não é gate final  
**Escopo:** código local, sem envio externo ou acesso à base operacional.

## Achados acionáveis

### HIGH — validação não transacional pode aceitar aprovação invalidada

`requireCampaignApproval` busca uma aprovação ativa e `inspectCampaignApproval` lê a revisão antes de reconstruir o snapshot; `sameRevision` usa o valor antigo de `invalidated_at`. A segunda chamada do worker, imediatamente antes do adaptador, ocorre fora do `BEGIN IMMEDIATE` do claim. Uma alteração e reversão concorrente pode invalidar a aprovação enquanto o snapshot está sendo calculado, e o resultado ainda corresponder ao hash antigo.

Reprodução determinística em banco `:memory:` com dados sintéticos: após aprovar uma revisão, substituí temporariamente a função de leitura de contatos por um wrapper que altera uma tag e a restaura antes de retornar os contatos. A trigger persistiu a invalidação durante a chamada de `requireCampaignApproval`, mas a função retornou sucesso: `{"allowed":true,"invalidated":true}`. O wrapper representa uma intercalação entre leituras, não uma demonstração de duas conexões reais ou de envio. O primeiro claim protegido por transação não comprova a consistência da segunda checagem.

**Ação:** estabelecer fronteira transacional coerente para validação e claim e impedir o sucesso a partir de leituras defasadas; testar com duas conexões e barreiras controladas. Documentar claramente o ponto em que uma transmissão é considerada iniciada e os limites para concorrência após o claim, incluindo descadastro e expiração.

### HIGH — custo por destinatário cresce com a audiência inteira

O worker chama `requireCampaignApproval` duas vezes por job. Cada chamada percorre contatos, recalcula público, ordena listas e calcula hashes do snapshot inteiro. Em uma prova local em memória, uma campanha com 15.000 contatos sintéticos exigiu **3.897 ms para 10 verificações**. É medida pontual, sem SLA ou extrapolação de desempenho de produção; demonstra que a verificação é repetida por destinatário e bloqueia o event loop. O teste de capacidade atual mede a criação de uma revisão, não o processamento de uma campanha inteira.

**Ação:** desenhar verificação eficiente que preserve invalidação permanente, janela e elegibilidade individual sob concorrência, sem apenas remover checagens; medir processamento de lote/worker com audiência representativa, inclusive impacto sobre descadastro e controles.

### MEDIUM — inspeção não expõe os detalhes congelados da revisão

O payload persistido inclui `content`, remetente, `settings` e os públicos solicitado/elegível/excluído; `inspectCampaignApproval` retorna hashes, janela, checks, contagens e estado, mas não permite inspecionar os detalhes congelados. Consultar o draft atual não substitui inspecionar a revisão histórica. Os endpoints também não oferecem paginação da audiência.

**Ação:** definir contrato autenticado e escopado por tenant que permita inspecionar conteúdo e público da revisão preservada, com paginação/minimização e sem registrar destinatários em logs gerais. Cobrir acesso estrangeiro e divergência do draft.

## Cobertura ainda pendente

- Testes com duas aprovações concorrentes e com edição/invalidação concorrente à aprovação e à criação da fila.
- Migração real `0001 → 0002` e rollback permitido em fixture representativa com verificação dos dados históricos; os testes do serviço inspecionados criam diretamente `APPROVAL_SCHEMA_SQL`.
- Revisão de compatibilidade do piloto e fluxo de CLI; o desenvolvimento seguia em paralelo no momento desta análise.

## Identificação dos arquivos revisados

| Arquivo | SHA-256 |
| --- | --- |
| `server/app.mjs` | `c9ee34b6aaddf57c3d522ef4b0856868247ecc6d79a063202b99553521cb21a7` |
| `server/campaign-approvals.mjs` | `16d5a2fd6663c41cd75c829d2a8416b63ff905dc982a7ee022b4cbfb5e09c34f` |
| `server/campaign-approval-contract.mjs` | `84f89e16bfcee8d1a8763eb3574ae68788a2076947b0e7da149d732a1bb60cfe` |
| `server/migrations/0002-campaign-approval.mjs` | `5453c06427873f20085b0d7a86ff13dd39a28c53eca879e3c4fd6189acf05c73` |
| `tests/campaign-approval-queue.test.mjs` | `98f92951d566b7e529898d53abdeca5cc5fa1b1db9492ab066f22886ead657c1` |
| `tests/campaign-approval-performance.test.mjs` | `da36b57773fc178a130e69c4b2a5eb953dcab0050a27bdb9440e39b30aa81c50` |
| `docs/stories/1.1.story.md` | `c1f5440cf49ef238a1e044f2635f99268dddf23bad316585b0bb0785669a2b13` |

Os hashes são de um instante da revisão e precisam ser recalculados após qualquer alteração paralela. CodeRabbit está desabilitado; análise manual. A pré-revisão não comprova QA final, deployment, provedor, entrega nem uso operacional.
