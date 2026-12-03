# Contratos operacionais separados do spool — 03/12/2026

Recorte em andamento, Stories 0.2/1.1. Implementa contratos aprovados pela arquitetura; **não constitui ainda composição produtiva, persistência operacional ou habilitação de ACK/Delete**.

## Implementação

- RPC `POSTA_SPOOL_AUTHORITY_RPC_V1`, domínio de assinatura `posta/spool-authority-request/v1`, rotas fixas `/v2/spool-authority/<method>`; store exclusivamente `spool`. Recusa métodos/operationTypes main, override de identidade/tabela, replay de resposta e resultado que declare ACK. Não emite capability de autoridade a partir de JSON.
- Projeção de transações reutiliza `freshness-dynamo-protocol` para reserva/confirmação/observação/cancelamento/barreira. Partition preservada `INSTALL#<installationId>#STORE#spool`; IDs não permitem `#`. Builder não faz I/O, não substitui inspeção física da tabela e ainda requer guards atômicos root/GENV2 antes de despacho.
- Registro `POSTA_SPOOL_KEY_REGISTRY_V1` com assinatura Ed25519 de domínio exclusivo, JSON canônico e cadeia completa contígua até digest esperado. Entradas payload/dedup separadas, materialCommitment e keyId imutáveis, histórico sem reatribuição e sem reativar chave substituída, geração/época sem retorno e nonceHead sem regressão óbvia. Atesta somente assinatura/histórico: retorna explicitamente `authorityCurrent/materialWritePermitted/continuity/epochFresh/ack/send=false`.
- Codec Python `POSTA_SUPERVISOR_SPOOL_SCOPE_V1`, kinds spool-persist e três recovery. Recusa persist em recovery e material main. Ainda não ligado ao loop FD6; a composição futura usa o mesmo socket/dono/scope ativo, sem segundo leitor.

Os wrappers MAIN, suas rotas/bytes e o bloqueio de produção das factories experimentais permanecem sem alterações por este recorte.

## Provas

- Node25/macOS: 16/16 (13 novos +3 contrato MAIN).
- Python/macOS: 4/4 codec.
- Node22.23.5/Linux: 6/6 registro, em contêiner `--network none --read-only --cap-drop ALL`; somente sources/testes explicitamente copiados, sem credenciais. Teste criptográfico real, não serviço systemd/autoridade externa.
- Lint passou (6 informações já presentes). Typecheck passou; a implementação posterior e o snapshot final estão em spool-key-registry-global-local-20261203.md. `npm test` geral coordenado pelo agente raiz, sem execução concorrente adicional neste recorte.

## Integração restante e limites

A GENV2/handover MAIN existente acopla main+DLQ e não será rebatizada. SPOOL precisa root/GENV2/receipt/witness próprios e primeira instalação explícita, sem predecessor fictício. FDs29/30/31 foram propostos porque helpers já usam26–28; a disponibilidade precisa ser comprovada em todos papéis antes de alterar launcher/units/profile.

A cadeia por instalação não comprova exclusividade do mesmo material em OUTRA instalação, pois o HMAC inclui installationId. ADR-011 exige provedor de unicidade fora do backup e prova atual de continuidade do alocador. Implementação não inventa esses fatos: faltam provisionador/registro global e testemunho atual autenticados para emitir a capability privada de escrita. NonceHead histórico não substitui a verificação do alocador durável.

Executor experimental ordered-spool usa caminho diferente do journal operacional V2. A entrada produtiva deve autenticar contexto/scope/autoridade e emitir capability privada adequada; retirar apenas a recusa NODE_ENV seria incorreto. Persistência/recovery devem ser provadas em processos antes de barreira de negócio/cutover/ACK. Nenhuma chegada ainda não persistida é declarada protegida.

File List e hashes estão no JSON adjacente. Este relatório é checkpoint parcial explícito e não encerra o goal.

Este checkpoint precede o builder global e sua auditoria; os hashes finais de todos os arquivos estão no relatório `spool-key-registry-global-local-20261203.json`.
