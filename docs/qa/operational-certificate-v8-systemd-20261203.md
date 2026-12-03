# Canal de certificados SNS V8 — 03/12/2026

O ensaio5 passou com pacotes instalados e processos reais em Docker/systemd privado, rede externa desabilitada. O perfil8 acrescenta o helper Python dedicado ao receiver/perfil7. O envelope FD6 V4 contém `certificateConfigured`; os envelopes legados permanecem exatos. O getter privado retorna somente sessão local, boot e InvocationID do supervisor depois de revalidar contexto e FD6 originais.

O supervisor distribui FD33 por SCM_RIGHTS em protocolo próprio e liga ambos os processos a PID/starttime/pidfd, UID, unit/cgroup/InvocationID e artefato pinado. O helper recebe a sessão diretamente em memória, sem FD34 ou variável de ambiente. O coordenador confronta o vínculo com FD6. Os dois inodesFD33 e os dois FD32 foram observados. Helpers de autoridade, app, receiver e diagnóstico não herdamFD33.

A composição recebeu dois POSTs e manteve503; o token sintético desconhecido foi indisponível, SNS `{}` foi rejeitado como inválido pelo verificador configurado. **Esse ensaio não fez uma consulta HTTPS nem validou assinatura SNS.** Os sete casos Node→FD33→serviço Python→TLS/RSA local estão no relatório separado do dev, com CA/DNS de fixture. Não são uma prova AWS nem substituem uma prova TLS positiva nessa composição systemd.

Os processos permaneceram estáveis25s, com maior intervalo observado do watchdog2,517542s para limite3s (amostragem150ms). Ao parar o helper de certificados, todos os PIDs da geração terminaram e o SHA de `generation.dirty` foi preservado. O caminho MAIN também confirmou uma única operação de consentimento por autoridade sintética. Isso não valida disponibilidade sob carga ou AC9.

Os ensaios1–3 localizaram incompatibilidade do pin legado do launcher (64hex semLF, enquanto novos pins exigemLF); somente a leitura dessa credencial legada passou a aceitar os dois formatos já suportados pelos demais papéis. O ensaio4 encontrou a segunda guarda de argv do coordenador sem permissão exata de leitura `fdinfo/33`; a guarda foi alinhada, sem liberar diretório `/proc` genérico. Diagnóstico usa somente tipo e posições de código, sem mensagens ou conteúdo.

Gates: brokerLinux6/6; perfil/envelope3/3; modoJSV7/V8 2/2; inventárioFD2/2; launcher12/12; profile15/15; conjunto supervisor151 total,137PASS/14skips; correção independente de config6/6; pacote25/25; lint/typecheckPASS. Suíte npm integral é coordenada pela raiz, não alegada aqui. JSON adjacente:46 hashes de fontes e12 logs. Novos ensaios ou mudanças posteriores exigem evidência própria.

Permanecem sem confirmação: persistência/autoridade spool, replay, barreira global, ACK, DeleteMessage, envio, IAM e implantação. Nenhuma AWS foi acessada. Próximo ensaio autorizado: SNS assinado e TLS real na mesma composição, com DNS/CA explicitamente locais ao container, ainda503.
