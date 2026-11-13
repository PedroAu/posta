# Story 0.5 — rework parcial de corrupção no replay

**Estado:** revisão independente pendente; não autoriza integração.

Uma falha de leitura/autenticação do envelope agora tenta registrar `quarantine` sob o lock da identidade antes de tocar o banco principal. A quarentena também se aplica a um registro já processado, sem desfazer um efeito principal confirmado. Se a transação de quarentena não puder começar ou confirmar, o replay retorna erro e marca a instância de spool como incerta: `status().clean` fica falso e novas gravações são recusadas.

Os testes de replay e spool passaram 24/24 em fixtures. Eles cobrem adulteração de ciphertext, tag e campo de AAD, ausência de efeito principal, preservação de efeito anterior, falha de escrita e retry, concorrência de duas conexões, e persistência da quarentena após reabertura. Lint, typecheck, suíte completa e build concluíram com exit 0 após a alteração.

**Limitação importante:** a marca de incerteza por falha de commit é apenas memória local; se não for possível persistir a quarentena, outra instância ou reinício ainda pode observar `clean=true`. Não usar esta primitiva como barreira global até existir reconciliação durável e verificação independente. Não se comprovaram crash real, EIO físico, integração SNS, fencing ou operação em produção. A Story 0.5 permanece `InProgress`.
