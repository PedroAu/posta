# Aplicação operacional e FD7 sob systemd — 2026-12-02

**PASS**, ensaio `--application-operation`, saída 0. JSON irmão contém resultado completo, versões e hashes das fontes medidas. Logs locais: `/tmp/posta-application-systemd4.log` e `/tmp/posta-operational-v2-systemd-composition-journal.log` (journal antes do encerramento provocado).

## Resultado observado

A aplicação e o coordenador usaram seus entrypoints reais, sem injetar chamada de domínio. Ambos foram empacotados e instalados pelas CLIs reais, com protocolos de release de produção, em Docker Linux isolado `network=none`; identidade, sessão e autoridade mTLS são sintéticas locais.

- Perfil protegido V5 amplia o V4 para o papel de aplicação separado. Supervisor valida sua seleção própria, Python/Node, UID, argv exato, FDs 7/19–22, hashes/inodes e InvocationID. Coordenador mantém exatamente três PIDs e os controles anteriores.
- Launchers autenticam FD7 por peer credentials, desafio e identidade systemd; o listener temporário é fechado. O fechamento comum dos descritores agora aceita também o conjunto exato da aplicação.
- POST retornou 200/completed. Repetição do mesmo identificador e GET retornaram o mesmo epoch. Payload conflitante: 409. Sessão ausente e inválida: 401. Origem diferente: 403.
- Uma reserva e uma confirmação na autoridade; um registro de auditoria e um epoch atual no main. Head local e remoto: posição 1, versão 44. A repetição não criou nova reserva.
- Seis serviços permaneceram ativos por 25 segundos. Maior intervalo observado entre timestamps do watchdog: 2.082825 s (limite 3 s, amostragem 150 ms). É uma observação deste ensaio, não limite universal de latência.
- A aplicação e o observer não puderam abrir credenciais do coordenador por máscara de namespace; dialers tiveram EACCES por DAC. O relatório distingue esses mecanismos.
- SIGTERM na aplicação encerrou o canal e levou todos os PIDs da geração a zero; supervisor terminou fechado/failed, preservando exatamente o hash de `generation.dirty`. O ensaio parou as dependências restantes e removeu seu container.

## Validação e limites

113 testes Python: 112 PASS e 1 skip de plataforma. Lint e typecheck PASS. Suíte JavaScript: 1746 total, 1728 PASS, 18 skips, 0 falhas. Os skips não são provas dos cenários omitidos.

A recuperação anteriormente comprovada usa perfil V4 e entrada de fixture adaptada; este ensaio V5 comprova ingresso normal por HTTP e contenção na perda da aplicação. Não comprova recuperação V5 integrada, scheduler, SES, entrega de mensagens nem prontidão em produção. Nenhum recurso AWS ou serviço externo foi usado.

Os ensaios intermediários 1 e 2 localizaram respectivamente conjunto de FDs ausente e classificador de máscara da fixture; o resultado final acima é do ensaio 4, após as correções e a revalidação do carregador. O ensaio 3 está preservado no JSON como histórico.

**Revalidação concluída:** QA motivou restrição adicional de `node:module` a módulo virtual no loader da aplicação. O ensaio 4 passou com o empacotador `b8a79ff1838881f21f31484a3bf3c767a9bff4944c939f9e4724944a833178b5` e release app `6fd229694b795d66392e9852932f76d697d6dade9a9a6eb967ecb40ce27cdaa0`. Somente esse Python mudou desde os gates JavaScript completos; a validação adicional dirigida teve 10 PASS e 3 skips, além das contraprovas Node22 independentes e do ensaio systemd real.
