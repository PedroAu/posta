# Revalidação FD7 — ensaio app5

PASS no Docker Linux/systemd isolado, sem AWS nem envio. Executado com o helper FD7 que aceita somente os grupos nomeados do coordenador, incluindo o grupo opcional de diagnóstico. A aplicação permanece restrita ao grupo próprio e ao grupo de domínio.

POST, repetição idempotente e GET retornaram 200; conflito 409, sessões ausentes/inválidas 401 e origem divergente 403. Banco: uma auditoria e um epoch; autoridade sintética: uma reserva e uma confirmação. Os serviços mantiveram 25 segundos de saúde, com maior intervalo observado de watchdog de 2,361763 segundos para limite de 3 segundos. Encerrar a aplicação conteve todos os processos da geração e preservou a marca dirty.

O JSON guarda releases, hash do helper e hash do log `/tmp/posta-application-systemd5.log`. O runner não exportava o manifesto das fontes do supervisor; não atribuímos as alterações V6 posteriores a este ensaio. App4 permanece evidência histórica de outros bytes. Não comprova SES real, IAM agregado nem agendamento automático.
