# Escopos temporais de controle da fila — 03/12/2026

Recorte @devops da Story1.1. O supervisor agora reconhece `queue-operation` e `queue-resume`; ambos são recusados em recuperação. Pausa/cancelamento/limpeza não dependem de prontidão temporal. Retomada compartilha a condição temporal de `schedule-stage` e `schedule-publish`: sessão runtime convergida, perfil com diagnóstico configurado e amostra kernel estrita no grant.

O grant contém os nove campos já consumidos pelo cliente JS. Durante o escopo ativo, cada poll ocioso e pedido, inclusive end, revalida estado/flags do kernel, boot, monotonicidade e intervalo. Expiração de60s, salto incompatível ou aumento da incerteza além do intervalo concedido fecha o canal com revoke; end não é confirmado. O dispatcher MAIN reconhece os quatro tipos de autoridade correspondentes, preservando store e protocolo fixos.

Validação: sete testes novos de escopo; conjunto supervisor127 testes/126PASS/1skip; dispatcher26 testes/21PASS/5skips. As contraprovas usam amostras controladas e o harness existente de identidade/inspeção, não representam um ensaio kernel/systemd temporal real. Os hashes e logs estão no JSON adjacente.

**Limite operacional:** a comparação é deliberadamente conservadora. Crescimento normal de `adjtimex.maxerror` pode revogar um escopo longo, porque não foi inventada uma tolerância de deriva. A política de crescimento baseada em limite devolvido pelo kernel ainda precisa decisão/ensaio; não há comprovação de disponibilidade para uma operação com vários segundos. A validação end ocorre depois do commit e não substitui os fences JS imediatamente anteriores ao commit. Este incremento não confirma AC9, execução automática, IAM ou envio real.

Lint e typecheck gerais passaram no recorte conjunto issuer. A suíte npm completa é coordenada pela raiz após estabilização das fontes concorrentes. Nada foi implantado nem enviado.
