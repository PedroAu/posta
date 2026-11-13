# ADR-019 — Reconciliação de pedidos de agendamento

Status: implementação local, sujeita a revisão independente; não libera envio nem implantação.

O cliente gera uma UUID v4 para cada pedido antes de enviá-lo e preserva a chave e o conteúdo do pedido até obter resultado terminal. A sessão determina tenant e ator. A operação vincula SHA-256 do conteúdo canônico, ação, tenant, ator e campanha; reutilizar a chave com outro conteúdo é conflito.

`POST /api/campaigns/:id/schedule-operations/:operationId` aceita `{action:"create",revision,dueAt,mode}` ou `{action:"cancel",intentId}`. A intenção ou cancelamento, auditoria e resultado terminal são confirmados na mesma transação. Uma repetição com chave e conteúdo iguais retorna o resultado gravado. `GET` da mesma URL consulta o resultado com sessão autorizada; 404 não comprova que um POST atrasado não possa chegar.

Se o resultado for incerto, `POST` na mesma URL com `/close` e o mesmo conteúdo serializa com a execução. Se vencer, registra `closed` durável e um POST tardio não altera intenção; se a execução vencer, retorna seu resultado terminal. A falha ou timeout do fechamento permanece incerta e não autoriza nova tentativa com chave diferente. Uma linha `request` persistida por corrupção ou acesso privilegiado é apresentada como pendente e não é silenciosamente fechada ou executada.

Os registros são imutáveis após estado terminal e entram no estado protegido dos backups. Chaves não são apagadas automaticamente. Sem janela de retenção e limpeza segura definida, a tabela cresce. Segurança pressupõe acesso íntegro ao banco e fencing da implantação; não há âncora externa. Os POSTs legados de criação e cancelamento retornam HTTP 410 e exigem atualização do cliente; a consulta de histórico permanece disponível. A rota de agendamento simulado continua independente. Pedidos já atendidos por uma versão antiga antes do bloqueio não são revertidos: a transição de versão exige drenagem e contenção, e tombstones não cercam processos antigos em execução. Toda intenção continua em `pending_safety_gate`, sem materializar jobs ou enviar mensagens.
