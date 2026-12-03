# QA funcional independente do ingresso — 03/12/2026

Stories 0.2 e 1.1. Revisão do snapshot identificado em `operational-ingress-verification-20261203-hashes.json`; os 26 hashes de arquivos e logs conferiram durante a revisão.

- Node 22.23.5 em contêiner Linux sem rede, workspace somente leitura: 10/10 testes de consulta pública, verificação SNS e ingresso durável passaram.
- No mesmo ambiente, o ensaio de socketpair FD32 e HTTP executou seis casos, com verificação RSA sintética e revogação FD6 durante consulta de certificado. O resultado registrou zero reservas novas, `ack=false` e `persistenceConfirmed=false`.
- A primeira tentativa do ensaio com UID 1000 falhou na pré-condição do materializador administrativo. A repetição com root no contêiner isolado passou. A chamada direta no macOS também foi recusada pela pré-condição Linux.
- Consulta de token válida produz página sem expor dados pessoais; entradas inválidas e SNS malformado recebem os resultados exercitados pelos testes. Nenhuma assinatura ou resposta de verificação constitui recibo de persistência.

O peer operacional autenticado, a origem TLS produtiva do certificado, a persistência no spool, o replay e a barreira de envio continuam sem comprovação neste recorte. Nenhum ACK, envio ou acesso AWS foi realizado. A contraprova anteriormente bloqueada pelo sistema não foi repetida.
