# Revisão independente da seleção de recuperação V5

02/12/2026. Story 1.1, ADR-018 seção “Seleção autenticada de recuperação no coordenador V5”.

## Parecer sobre código e testes dirigidos

Sem achado bloqueante confirmado no recorte revisado. O servidor deriva modo do manifesto/request protegidos, exige launcher antes de runtime no perfil V5 e não aceita modo fornecido pelo cliente. O desafio, a ordem das fases, o vínculo de PID/starttime/InvocationID e a seleção da release permanecem conferidos. O modo JavaScript fica em WeakMap privado e os scopes posteriores precisam conservar a mesma identidade.

O launcher omite o canal da aplicação somente após resposta autenticada de recuperação. Ausência de FD7 não seleciona modo. O perfil restrito retira a aplicação das units exigidas e conserva seu papel no inventário de exclusão. O entrypoint consulta o modo antes de abrir o canal de domínio. O contrato V4 permite scopes anteriores sem as duas fases obrigatórias V5; o servidor continua aceitando a consulta runtime adicional do entrypoint atual quando a policy V4 está selecionada.

A rotina automática executa apenas reconciliação da última operação local autenticada. O executor exige cabeça remota exatamente compatível ou descoberta preparada com a identidade e a cadeia da mesma operação. Depois observa a operação exata e verifica novamente a cabeça. Não usa apenas posição positiva nem seleciona cancelamento/barreira como fallback. O caso de reserva preparada alheia é recusado antes de confirmar ou cancelar.

Validação independente executada:

- **68 testes Node aprovados**: contexto principal (27), executor e fronteira transacional. Log `/tmp/posta-qa-v5-main.log`.
- **10 testes de scope aprovados**: fases únicas e ordenadas, recusa de modo escolhido pelo cliente, replay, identidade, mutação normal em recuperação e cleanup.
- **12 testes do launcher aprovados**: log `/tmp/posta-qa-v5-launcher.log`.
- **3 testes novos, dez casos**, em `qa_supervisor_mode_launcher_test.py`, passaram em Linux root isolado com socketpair real: normal/recovery válidos, divergências de fase/request/digest/release/InvocationID e substituição de supervisor durante a resposta. O socket e SO_PEERCRED são reais; a consulta systemd foi mockada explicitamente. Portanto esses testes não substituem a prova de processo instalado.

## Limites de evidência integrada

A primeira execução V5 informada pela infraestrutura, `/tmp/posta-v5-recovery1.log`, foi inspecionada: usou entrypoint sem adaptação, respondeu HTTP 503 na perda de confirmação e recuperou sob nova sessão com aplicação omitida. Ela antecede a inclusão da verificação de pathname/diretório do socket também na fase launcher. A execução positiva final e a negativa de aplicação indevida precisam ser avaliadas em seus próprios artefatos/hashes antes do aceite integrado final.

Na revisão posterior, foram conferidos `/tmp/posta-v5-recovery2.log` e `/tmp/posta-v5-recovery-negative2.log`, já com a validação adicional do pathname. O positivo conserva dirty, inode main, cabeça completa, auditoria e época únicas, com uma reserva e uma confirmação. O HTTP anterior responde 503, e a sessão nova registra `reconcile-committed/reconciled`; as chamadas à autoridade passam de cinco para nove por observações. O negativo tenta iniciar a aplicação durante recuperação e registra sua recusa, sem resultado de reconciliação e sem nova chamada à autoridade (cinco antes e depois). Ambos declaram entrypoints não adaptados e preservam os mesmos invariantes de banco.

Todos os hashes de fonte presentes em `operational-v5-contained-recovery-20261202.json` conferiram no momento da revisão. A infraestrutura confirmou depois o término do negativo final com código zero e consolidou os dois status como PASS. O parecer é favorável a esse recorte integrado de recuperação causal de commit exato, sem ampliar a conclusão para recuperação geral.

A prova de omissão do canal de domínio é a seleção do launcher/entrypoint, a política sem aplicação e o argv sem permissão fdinfo7. Não foi usada uma observação de ausência numérica de FD7 dentro do Node: o runtime pode reutilizar esse número para descritor interno. Essa distinção foi acordada com infraestrutura para evitar uma afirmação mais ampla que a evidência.

O parecer não aprova recuperação geral de reservas sem efeito local, scheduler, envio SES ou implantação.

```text
446971ebdc6114a1fa32d133299d985ed2dc1bdfc6116badf06405eb90020bbd  scripts/posta_supervisor_operation_scope.py
8bfe7ef5dfeb8dd50c152ff96ceedea2557079e51978f84298d20016a2895fde  scripts/posta_intake_coordinator_openat.py
873684c5fb058b6f8c4a351871a3b335bb759bf6abea7fb6364513a6d4099e2b  scripts/posta_supervisor_role_profile_v2.py
3f1a905a6bb649c66a7893541cbccb47df1c493586e8839081a9d9c11c4590b0  server/intake/operational-supervisor-scope.mjs
c40a58c65e36ebabc44c763fe31154ec4aeb3796e918a32d7c412846eefc2c50  server/intake/operational-coordinator-recovery.mjs
c0f073bd60288e0c4fd6531893e2cea8e7621e2df2d51a006dc44a7a80fdf6c0  server/intake/async-commit-executor-engine.mjs
b1f18aef265ccabdbd5ba2ee780bcca277e16cb1f953ed2a98e514ebce88bbc0  tests/qa_supervisor_mode_launcher_test.py
```
