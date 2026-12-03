# Revogação FD6 durante consulta de sessão — 03/12/2026

QA reproduziu auth.inspect retornando dados depois de closeOperationalSupervisorSession durante await observeHead. A resposta agora falha: o contexto revalida a capacidade original após resolver o modo, auditorias assíncronas, KDF e observação remota, além das fronteiras de leitura e imediatamente antes de retornar. Isso inclui o fallback completo e os resultados de login/logout, sem alterar o protocolo remoto nem adquirir um scope de escrita para o GET.

A nova assertOperationalSupervisorSession é síncrona. Exige o objeto original no WeakMap, modo resolvido, contexto original, ausência de operação FD6 concorrente, sessão aberta, mesma identidade main/boot/InvocationID e modo esperado. Faz poll FD6 antes e depois do repin; EOF/dado inesperado/falha fecha e invalida a sessão. Objeto serializado do modo, clone, capacidade não resolvida, contexto diferente e modo recovery não autorizam consulta normal. Nenhuma callback externa é usada para comprovar validade.

## Evidências

-12/12 Node22 Linux: contraprova QA original, HTTP auth e readset, zero reservas na revogação.
-50/50 Node22 Linux UID1000: main coordinator e witness. A primeira execução como root falhou na guarda de não gravabilidade do witness; não se alterou essa guarda. A única asserção obsoleta do teste HTTP esperava503 para login vazio enquanto a rota não existia; agora espera400, preservando a verificação de nenhuma operação adicional.
-3/3 Node22 Linux finais: QA observeHead e guards de capacidade falsa/não resolvida/recovery/contexto diferente/fechada/EOF; falha permanece latched após o transporte voltar a responder.
-Pacotes25/25, lint (seis infos preexistentes), typecheck e diff-check aprovados; lint dirigido repetido após o segundo poll síncrono.

Logs em /tmp/posta-session-revocation-{fix,regression-final,guards-final,packages}.log. A suíte geral final permanece a cargo do coordenador após freeze. Sem mudança em arquivos de checkpoint/readset/compacto do especialista dados. O benchmark do recorte anterior é histórico, anterior a estes polls adicionais; não estabelece AC9 ou tempo desta versão. Sem AWS/envio/ativação.
