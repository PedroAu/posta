# Consulta operacional de fila e revogação — recorte local

Data: 2026-12-03. Sem AWS, envio ou promoção de produção.

## Implementação

`GET /api/campaigns/:campaign/report` atravessa HTTP/FD7 e domínio privado, reautoriza sessão/tenant/owner e verifica journal/head/fence. Usa o agregado canônico legado no snapshot final, sem expor destinatários ou credenciais. A consulta não reserva nem modifica a autoridade. O fallback de auditoria integral permanece.

A consulta de operações de agenda revalida a capability FD6 antes e depois dos awaits, inclusive `observeHead`, e antes de devolver o resultado. Sessão fechada durante a observação não retorna dados; objetos que imitam a capability são recusados.

O claim de um job publicado exige o estado efetivo `queued` da campanha no mesmo UPDATE. Seleção anterior seguida de pausa/cancelamento não permite adquirir o job; retomada válida permite claim. Isso não equivale à implementação completa de controles FD7 ou à prova do último fence antes de rede.

## Evidências

- Relatório HTTP/FD7 e regressão legado: 5/5 Node 22 PASS, 13,84 s.
- Revogação de agenda e regressão QA de sessão: 8/8 Node 22 PASS, 15,89 s; o teste comprova que o hook de revogação ocorreu durante `observeHead`.
- Claim atômico, controles legados e leitores de staging: 25/25 Node 22 PASS, 10,09 s.
- Logs copiados ao lado deste relatório e manifesto SHA-256 das fontes específicas. A fixture compartilhada recebeu opção de tombstone `scheduleOperationId` sem alterar defaults; seu hash não é congelado aqui porque dados adiciona uma opção independente.

Gates finais deste recorte: `npm run lint` e `npm run typecheck` terminaram com exit 0. Não substituem a suíte completa coordenada.

## Limites e continuação

Pause/resume/cancel por FD7, operação UUID persistida, resposta legada reconstruída em páginas e cleanup limitado ainda não foram implementados neste recorte. O contrato de arquitetura exige versão monotônica persistida e integração de todos os writers, marker observado por claim e último fence, resume com diagnóstico/relógio, resultado histórico determinístico e autorização por página. A rota de relatório está implementada; não declarar controles completos.

AC9 permanece pendente: a consulta mantém auditoria integral. Os testes não são baseline concorrente nem ensaio de envio. A suíte npm integral será coordenada após estabilização de infra/dados; não foi repetida neste recorte. Stories 1.3 e 1.5 permanecem Draft.
