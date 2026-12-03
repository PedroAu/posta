# Estado operacional e guardas compactas — 0016

Data: 03/12/2026. Desenvolvimento local autorizado na Story 1.2 Draft, conforme ADR-019. Não representa ativação, implantação, aceite AC9 ou autorização de envio.

## Implementação

A migração aditiva 0016 preserva os bytes das migrações anteriores e das entidades existentes. Adiciona `campaign_runtime_status`, ligado a tenant/campaign/revision/materialization/generation e versionHash aprovado, com versão monotônica para CAS. Publicação mantém `entities.data` intacto: escreve o estado operacional e o marcador na mesma transação capturada/journalizada. O baseline é validado por raízes correntes e pela projeção/validação original; versionHash isolado não concede autorização.

`effectiveCampaign` conserva campos históricos por presença de chave, inclusive null explícito. O store central, store privado de agenda, checagem de aprovação do job e SQL de seleção do worker usam o estado efetivo. Controles continuam sem reescrever o conteúdo editorial; alterações semânticas/REPLACE/delete de campanha materializada são recusadas, preservando o fluxo de duplicar e revisar. Campos operacionais conhecidos são os mesmos do predicado legado de invalidação, e metadata não mapeada permanece no conteúdo original.

`campaign_schedule_stage_scope` é emitido pela decisão privada após provas, contém nonce estável, head/root, baseline e validação ativa, e é removido na mesma transação. Ausência de scope e sidecar é provada por índices autenticados. O modelo independente de delta foi ampliado com INSERT/DELETE exatos do scope; a comparação obrigatória do batch continua ativa. Bootstrap/auditoria recusa scope persistente. Predicados históricos de staging, associação de aprovação e publicação são preservados em CASE lazy. O ramo compacto não lê `campaign_revisions.payload` nem reescreve `entities.data`. Nova intenção sobre campanha com sidecar também é recusada, sem interpretar o draft histórico como estado atual.

## Evidências

- Node 22.23.5/Linux, Docker sem rede: **16/16** dirigidos, 58,68 s. Novo esquema/domínio, segundo lote129, guards/identidades, regressões de leitores HTTP legados, e batch oracle.
- Observador SQLite independente em WAL: não vê sidecar/header/marker intermediários; rollback após inserir marker conserva invisibilidade, commit expõe uma publicação.
- Executor operacional V3, supervisor e transporte de autoridade sintéticos: compact-start/page/activate → initial → publish; confirmação incerta → contexto revogado → sessão recovery → confirmação exata → reopen. Cinco reservas/cinco entradas de journal, um sidecar/marker, dois jobs, sem repetir efeito local ou reserva.
- **40/40** migração/bootstrap/forward recovery Node22, 18,06 s. Três expectativas de contagem antiga foram atualizadas para16; nenhum contrato histórico foi alterado.
- **25/25** testes de empacotamento. Lint sem erros (seis infos existentes), typecheck PASS; diff check PASS.
- QA independente comunicou **3/3** Node22 PASS, incluindo null/ausência, controles e cota, e oracle certificado com rebuild. Parecer/arquivo QA são evidência separada.

Logs completos e hashes das fontes estão neste diretório com o prefixo deste relatório. Tests: `tests/campaign-runtime-status.test.mjs`, `tests/operational-runtime-status-v2.test.mjs`, regressões `campaign-schedule-staging-readers` e `stage-batch-readset-v2`.

## Limites e próximos gates

A implementação de stage/publish ainda conserva a auditoria integral. Os tempos dos testes não são benchmark e não estabelecem ganho/aceite AC9. O trio compacto e certificado mantêm seus contratos anteriores; 0016 não amplia o fastpath por inferência. É necessária nova medição com sondas funcionais e escala, sob coordenação exclusiva do host.

A cobertura deste marco integra leitores/helpers do produto legado e o executor/scheduler privado. O ingresso operacional FD7 para controles, relatório, descadastro e feedback ainda depende de suas próprias fatias do goal; rotas ausentes não contam como sondas funcionais. Não foi executado envio nem chamada AWS. A composição Linux systemd e a cerimônia administrativa para selecionar schema0016 não foram testadas neste marco. O plano compilado de migração target0013 continua intacto: não migra automaticamente bancos operacionais para0016.

A suíte `npm test` convergida fica para execução única após estabilização da infraestrutura concorrente, por coordenação do agente principal; nenhum resultado intermediário ou histórico foi declarado PASS para estes bytes.
