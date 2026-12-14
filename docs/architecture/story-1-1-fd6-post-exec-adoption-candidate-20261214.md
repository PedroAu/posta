# Story 1.1 — contrato candidato de adoção FD6 após `exec`

**Estado:** proposta arquitetural para revisão; somente fixture Linux. Não autoriza `hello`, grant, GET 0019, escrita, seleção produtiva ou envio. A [Story 1.1](../stories/1.1.story.md) permanece `InProgress`.

## Problema e fontes

O [par Node selecionado](../../scripts/posta-closed-e2-pair-openat-fixture.py) preserva o mesmo PID do launcher após `execve`, com FD4/9 dos originais E2, FD7 de domínio e FDs19–22 da release. O novo FD6 da fixture prova somente topologia. O [bridge de recibos](../../scripts/posta-receipt-binding-peer-fixture.py) usa FD6 para o supervisor, FD7 para o diretório de ativação, FD8 para bootstrap e FD9 para conclusão **no processo filho**; estes números não colidem com FD7/9 do Node. O bridge verifica parentagem e credenciais do Node, e o [supervisor](../../scripts/posta-receipt-supervisor-fd6-fixture.py) exige intenção, terminal, `flock` lease, CAS credenciado e peers vivos antes do `hello`.

O [lançador JS existente](../../scripts/main-receipt-binding-peer-fixture.mjs) cria o bridge com `spawn` e guarda peer/canal em `WeakMap`. A [ativação F1a](../../scripts/main-checkpoint-receipt-fixture-activation.mjs) guarda contextos, lease, prévias e permit em memória privada; a [sessão FD6](../../server/intake/operational-main-receipt-supervisor-fixture.mjs) só aceita esse peer marcado. `execve` destrói essas marcas. FD6, um arquivo de handoff ou um resultado do CAS **não** podem ser convertidos na marca antiga. O loader CLOSED da release selecionada não admite `node:child_process`, `node:net` ou acesso geral a `/proc`; este contrato não propõe liberá-los.

## Responsabilidades candidatas

1. **Preparador F1a:** continua responsável pela projeção canônica E2, intenção e terminal autenticados e por consumir o permit de lançamento uma única vez. A transferência da produção desses artefatos para o launcher nativo **não está decidida**; requer equivalência de bytes, MAC, ordem de escrita/sync e recuperação testada. Nenhum segundo processo pode reconstruir ou aceitar o `WeakMap` antigo a partir de JSON.
2. **Launcher nativo selecionado, no PID final:** autentica release, par, geração E2, FD4/9 e controles; obtém ou recebe por transferência autenticada a mesma descrição aberta do lease com `flock`, fixa sua identidade e a conserva após `exec`. Só ele pode iniciar o bridge como filho antes do `exec`, com os FDs 3/6/7/8/9 próprios do filho. Essa integração precisa de um handoff de uso único vindo do preparador; até ele ser especificado e provado, o launcher recusa iniciar o bridge real.
3. **CAS externo:** conserva eleição e instância vencedora; não é inferido da projeção E2 nem do handoff. O bridge e o supervisor consultam o CAS por seus canais credenciados existentes. Morte, troca de instância ou resposta incerta fecham a sessão.
4. **Node selecionado após `exec`:** recebe FD6, FD7, FD4/9 e um FD protegido para o handoff, com lista exata verificada pelo launcher. Lê FD6 por `node:fs`; não cria processos ou sockets. Uma fábrica nova e restrita cria **nova** marca privada em `WeakMap` apenas após challenge de uso único ao supervisor e revalidação independente de par/release/geração, PID/starttime, peer FD6, intenção/terminal, lease e CAS. A marca antiga não é transferida. O supervisor autentica `SCM_CREDENTIALS`; o Node só verifica o descriptor e a resposta autenticada. O handoff é contexto para comparar, nunca autoridade suficiente.

## Ordem obrigatória e falha fechada

O bridge pode nascer antes do `exec`, mas não pode emitir `hello` nem grant antes de intenção e terminal duráveis, conclusão de ativação e prova do lease. A adoção só ocorre após o `exec` no **mesmo PID** e uma resposta a challenge fresco que vincule a invocação systemd e a declaração do par. Registrar a marca é a última etapa; em erro conhecido, timeout, ACK perdido, peer morto, CAS indisponível ou discrepância de inode/head/geração, fechar FD6 e a marca, sem reconectar ou trocar instância. Sem adoção confirmada, o FD7 continua deny-only. A prova `snapshotOnly:true` permanece distinta de escopo, grant de escrita, GET e autorização de envio.

## Protótipo anterior, sem autoridade

Antes de ligar a ativação F1a, provar uma **adoção topológica descartável**: o launcher entrega ao mesmo PID após `exec` FD6 e um handoff de uso único preso ao par/release/geração; uma fábrica isolada cria marca privada somente depois de um challenge de identidade a um peer de teste. Esse protocolo deve ter nome e resposta distintos do `hello` de recibos e nunca devolver `snapshotOnly`, lease observado ou grant. Conferir pelo observador root PID/starttime/cgroup/InvocationID, inode e peer FD6, FD7 independente, FD4/9 intactos e lista exata de FDs. Recusar handoff copiado/repetido, peer trocado ou morto, PID diferente, pin antigo, geração divergente, FD6/7/9 invertidos, FD extra, resposta tardia e tentativa de `hello` antes da conclusão. Repetir o POST deny-only pelo FD7 para provar que o novo canal não substituiu o domínio.

## Decisões abertas antes de implementar autoridade

- Quem produz a intenção/terminal e consome o permit sob o PID selecionado, preservando o contrato F1a sem reconstruir estado privado entre processos; como transferir a descrição aberta do lease e demonstrar que o `flock` e a guarda permanecem contínuos.
- Formato, custódia, autenticação independente e consumo único do handoff pós-exec; como o supervisor vincula esse handoff ao CAS e à ativação, sem confiar em bytes fornecidos pelo caller.
- Nova API de adoção e transporte FD6 por `node:fs`, separada dos tickets/`WeakMap` existentes; critérios de revogação após cada limite assíncrono e de recuperação após perda de resposta.
- QA da composição integral sob os dois processos selecionados, incluindo morte do preparador/bridge/CAS, reinício, competição de gerações e conservação de head, journal, originais E2 e sidecars. O CAS atual é de fixture e volátil; o host real e a origem V0 não foram qualificados.

Até essas decisões serem fechadas e testadas, a topologia FD6 é somente uma prova de descritores e o primeiro envio permanece **NO-GO**.
