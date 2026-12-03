# Controles operacionais de fila — 0017

2026-12-03. Implementação local, sem AWS/envio/implantação. Stories 1.3 e 1.5 permanecem Draft.

## Caminho implementado

As rotas POST `/api/campaigns/:campaign/pause`, `/resume` e `/cancel` agora atravessam o adaptador HTTP, o FD7 autenticado, a decisão privada, o scope FD6 e o executor main com reserva, journal e confirmação. GET report permanece no caminho canônico já entregue. Nenhum DB ou callback arbitrário chega ao adaptador.

A migração aditiva 0017 registra versão monotônica por campanha, resultado/UUID/ator/tenant/fingerprint e progresso de limpeza. Triggers acompanham escritores legados de entities e sidecar, inclusive transferência/exclusão/REPLACE. expectedVersion é opcional e protege o CAS; ausência conserva clientes antigos. Nome de confirmação mantém a semântica anterior. O cliente normal conserva UUID durante incerteza, sem retry automático; sucesso, conflito ou 404 terminal encerram a intenção para a próxima ação manual. Clientes antigos sem UUID recebem um por tentativa e não têm garantia de retry após perda total dessa identificação.

O resultado público conserva o objeto completo de campanha legado. FD7 devolve somente metadata e páginas de até 2048 bytes codificadas em base64; cada página reautoriza sessão/ator/tenant e head/fence. O adaptador confere offsets, tamanho, digest e UTF-8 antes de emitir qualquer JSON. A operação guarda campos operacionais, ordem de chaves e digest da base editorial; nunca substitui o resultado histórico pelo estado corrente. Drift editorial recusa reconstrução. Os registros não têm expiração ou purga neste incremento; a campanha processada continua preservada pelos controles legados. Uma política posterior de retenção não pode remover a base enquanto prometer replay.

Cancelamento publica imediatamente estado efetivo cancelled e a view projeta somente jobs não iniciados como cancelados. O timer privado continua limpeza em lotes de até 128 rowids (inclui IDs legados NULL), com progresso/resultado/journal no mesmo commit. Processing, accepted e resultados incertos não são limpos. A cota continua reservada até cada linha física sair de pending. O progresso não altera o resultado original do controle.

Retomada real SES/SMTP exige diagnóstico autenticado FD8 e relógio confiável sob grant timed, com rechecagem de aprovação, público, supressão, estado, versão e tentativas incertas dentro da transação. Simulação local preexistente preserva o comportamento legado sem conceder gate de provedor real. Claim e última validação de aprovação consultam o estado efetivo; finish not_started após cancelamento não recria pending depois da limpeza. Accepted/uncertain mantêm seu significado factual.

## Evidências

- Conjunto HTTP/FD7, revogação/readers e domínio: 12/12 Node 22 PASS (snapshot intermediário).
- Conjunto final do executor/HTTP/recovery/chunks e domínio/cliente: 7/7 Node 22 PASS; adicional local HTTP sem diagnóstico: 1/1 PASS.
- Migrações, fencing maintenance e domínio: 82/82 PASS; correção posterior de finish recebeu regressão maintenance/controles legados 68/68 PASS.
- Package coordinator/application: 25/25 PASS. Lint/typecheck exit 0; lint registra 6 infos anteriores e 2 warnings de literais Fn::Sub no teste spool, fora deste recorte. Diff check PASS.
- QA independente encontrou e confirmou a correção de dois problemas: UUID retido após 404 de outro ator e finish tardio recolocando queued após cancelamento/limpeza. QA final 7/7 PASS em relatório independente.
- Perda de confirmação no controle usa recovery-only e reabre sem segunda reserva ou duplicação de resultado. Testes de domínio cobrem 128 jobs, rollback, PK NULL, Unicode, logout, isolamento, mudança editorial entre páginas e ABA. QA cobre 256 jobs e cota conservadora.

## Limites operacionais

Não há claim de release, envio ou AC9. Controles/leitura/limpeza ainda usam auditoria integral; a aprovação na retomada pode percorrer o público. O schema 0017 invalida conservadoramente o pin do batch 0016: fallback completo permanece até revisão explícita, sem regenerar pin para contornar cobertura. A migração não foi aplicada a banco operacional, nem houve ensaio systemd específico 0017. O plano administrativo de migração compilado até 0013 não foi reinterpretado para selecionar 0017. A suíte npm completa aguarda freeze coordenado de infra/dados. Ingresso durável, worker de envio e demais gates do goal continuam necessários.
