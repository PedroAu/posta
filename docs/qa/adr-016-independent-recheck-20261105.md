# Rechecagem independente — ADR-016 e dependência de 0003

**Data:** 2026-11-05  
**Resultado:** CONCERNS para início da implementação; PASS parcial para tratamento documental dos três achados anteriores. Não é gate de operação.  
**Escopo:** revisão estática da ADR, migration 0003 local, runner, manutenção e caminhos de envio; sem dados operacionais, rede, testes ou implantação.

## Rechecagem dos achados anteriores

1. **Tentativa anterior `prepared` ou `uncertain`:** a ADR agora exige recusa de nova tentativa sob a mesma transação, enforcement em INSERT/UPDATE e cobertura com FKs ON/OFF. O índice parcial isolado não é apresentado como solução suficiente.
2. **Vínculos job/tenant/operação:** o texto exige igualdade de tenant, existência e estado aberto da operação, compatibilidade com canal e proteção de INSERT/UPDATE/DELETE/REPLACE nos pais e filhos. Ainda é necessário implementar e testar os detalhes e efeitos sobre fluxos legados.
3. **Capability para `send-test`:** a capability deve ser privada à requisição, sobreviver ao handler assíncrono e ser revogada depois, com recusa de fechamento na presença de `prepared`; testes de aborto, troca e falha de finalização foram exigidos. A especificação não prova fencing externo.

## Achado remanescente — estado incerto e diagnóstico de manutenção

A regra de impedir nova tentativa enquanto existir `uncertain` pode ser contornada se uma alteração comum converter essa tentativa para `not_started` ou `accepted` sem evidência. O texto define quando `not_started` é permitido e menciona reconciliação futura, mas não exige explicitamente guarda de transição que mantenha `uncertain` imutável até procedimento autorizado e auditado. Além disso, a ADR permite encerrar uma operação quando não há `prepared`; se existir tentativa `uncertain` em operação fechada e o job não estiver em `processing`, o `maintenanceStatus` atual pode reportar `drained:true`, pois só conta leases e jobs processando.

Antes de implementar 0004, especificar que `uncertain` não pode ser convertido, excluído ou substituído por mutação comum; qualquer resolução futura depende de contrato próprio, evidência e auditoria. Exigir que inspeção e gate de saída enumerem/classifiquem tentativas incertas mesmo com lease encerrado e que nunca interpretem `drained:true` como prontidão. Manter a saída e o envio bloqueados enquanto não forem satisfeitos os critérios de reconciliação e fencing das ADRs 007/014; não presumir que um resultado incerto foi entregue ou que sua ausência no provedor prova o contrário. Testar diretamente alterações de estado, DELETE/REPLACE, reinício, operação encerrada com job `failed`, FKs ON/OFF e concorrência com inspeção/saída. Uma eventual exceção operacional após fencing e reconciliação deve seguir os contratos aplicáveis, não ser inferida do estado da linha.

## Dependência 0003 → 0004

O catálogo local contém `0003-sns-event-identity.mjs`, que cria `sns_event_identities` e valida schema composto; o runner inclui a tabela no grupo de feedback de `captureProtectedState`. A ADR agora reserva 0004 e exige 0003 revisada e concluída, schema/checksum finais e preservação dos snapshots. Essa é a ordem documental correta para os bytes observados; a revisão da 0003 e os ensaios de migração/restauração não foram realizados neste parecer. Um arquivo presente não prova que o banco operacional tenha recebido a migration nem que seus bytes estejam estabilizados. Snapshot comparável entre versões, preservação integral dos dados de 0003, bootstrap e auditoria 0004 seguem pendentes de implementação e prova.

## Proveniência

| Arquivo | SHA-256 |
| --- | --- |
| `docs/architecture/decisions/ADR-016-identidade-operacoes-e-tentativas.md` | `b26daac3e619765ed54c335f9e7cca065f96e097a93ce7795c6e5326683e1ade` |
| `server/migrations/0003-sns-event-identity.mjs` | `9711c2a9e99111530f353d2b612f73f97a5c218d0091d602d643d289f84867a3` |
| `server/migrations/runner.mjs` | `fea0dcd30e6c924a2fdd5aaf460ff9e1c9a50238bd61abf6a044d1ba1fcef73a` |
| `server/maintenance.mjs` | `133274a6e25c7de9bdbfae8a0aa3b233781dd37b20fef9c20d92109338455d7c` |
| `server/app.mjs` | `63e211465f477ab1312b730d184cd6b943fc59446090f687e838649467c9902e` |

Resultado documental e restrito aos bytes acima. Alterações concorrentes exigem nova verificação. Não autoriza limpar leases, sair de manutenção, enviar ou implantar.
