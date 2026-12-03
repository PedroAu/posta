# Backend V2 dos testemunhos: transporte e limites de integração

Data: 02/12/2026. Stories 1.1 e 0.2. Resultado: implementação e testes locais de transporte; composição supervisionada **NO-GO**.

## Implementação

`scripts/posta-witness-observe-service.py` implementa o processo principal do observer. Recebe o listener systemd FD3 e usa o core Unix autenticado existente. O coordenador continua usando o FD24 privado com seu peer; o observer não usa FD24 como listener.

A view fixa de credenciais contém configuração de instalação/geração/época, planos, pins, CA e tokens Access separados para main/DLQ. Arquivos têm nomes fixos, limites, hashes e verificações de proprietário, modo, links e estabilidade. O core é executado a partir dos bytes cujo hash foi validado. O observer não abre o banco nem tem clientes AWS, SES ou SQS. Tokens não aparecem em erros; cópias imutáveis em Python/SSL podem existir até o encerramento do processo.

O processo conecta exclusivamente aos dois sockets Unix fixos. Antes do TLS, verifica a saudação específica de main/DLQ e as credenciais SCM de cada fragmento. O TLS termina no próprio processo principal, com CA explícita, validação de hostname, SNI e HTTP/1.1. A configuração usa `SSLContext(PROTOCOL_TLS_CLIENT)`, cujo contrato exige certificado e hostname válidos ([documentação Python 3.11](https://docs.python.org/3.11/library/ssl.html#ssl.PROTOCOL_TLS_CLIENT)). Nenhum proxy, URL ou destino chega pelo pedido do coordenador.

O POST é fixo em `/v2/witness/observe`. O parser HTTP limita cabeçalhos, corpo e bytes totais; aceita Content-Length ou chunked, recusa ambiguidades, compressão, respostas incompletas, extensões/trailers inesperados, status diferente de 200 e dados excedentes. Um prazo absoluto de 30 segundos começa antes da leitura do pedido pelo core e limita a consulta externa. A resposta deve corresponder a challenge, operação, plano, pins, versão mínima e estado RESOLVED/PENDING. O backend não verifica a assinatura criptográfica nem cria autoridade: a assinatura continua obrigatoriamente verificada pelo coordenador.

`scripts/posta-witness-egress-dialer.py` implementa duas instâncias fixas selecionadas pela unit, sem argumento de destino. Cada instância usa sua própria UID/GID, socket, allowlist e saudação. As identidades de observer/main/DLQ devem ser distintas. O dialer fixa PID, MainPID systemd, cgroup, InvocationID e pidfd do observer. O estado root-owned vincula kind, boot, digest, UID, IPs globais ordenados e porta 443.

A revisão identificou e corrigiu limites de tempo que antes poderiam ser ultrapassados durante connect ou verificação do peer: o orçamento efetivo é o menor entre a sessão e a expiração da allowlist, a conexão possui orçamento total de até quatro segundos, e o relay revalida prazo após callbacks e antes de leitura/escrita. Stop ou expiração após connect fecha explicitamente o socket. A allowlist tem TTL máximo de 120 segundos. Não há repetição automática de uma consulta HTTP cujo resultado seja incerto.

As seis units novas permanecem candidatas manuais. A unidade do coordenador passou a depender do observer e seu hash foi atualizado no instalador. Os arquivos V1 de observer/dialer/guard não foram alterados.

## Evidências

- Serviço: 13 testes Python aprovados no host e em Linux não-root.
- Dialers: 17 testes aprovados no host e em Linux; revisão final sem P1/P2 residual na fonte do transporte.
- QA independente: 30 testes de serviço/dialers e 28 testes de empacotamento/coordenador aprovados.
- Ensaio reproduzível: `npm run test:linux:witness-tls`, aprovado pelo implementador e pelo QA. Container `node:22.23.5-bookworm`, workspace somente leitura, `--network none`, limite de 128 processos e remoção ao terminar.

Saída do ensaio TLS:

```json
{"distinctDestinations":true,"gatesFalse":true,"httpBound":true,"rejected":["wrong-hostname","wrong-ca","wrong-tag","bad-response","timeout"],"scmCredentialsReal":true,"syntheticAuthority":false,"tlsSniBound":true}
```

O ensaio usa sockets, processos com UIDs distintos, SCM credentials, certificados/CA/SNI e TLS/HTTP reais dentro do container. Os planos, envelopes, view de credenciais e dialers do ensaio são sintéticos. Não existe assinatura de autoridade real nesse ensaio. Ele exercita `ObserverBackend`, não a inicialização completa `main()` com credenciais provisionadas, units e supervisor. A leitura/validação da view e a verificação criptográfica do coordenador possuem testes separados; isso ainda não equivale a uma prova simultânea da composição.

## Bloqueios preservados

**P1 de integração:** o supervisor e a role policy atuais aceitam somente os três serviços antigos. As novas units usam `system-posta.slice`; iniciá-las com esse perfil provocaria rejeição dos cgroups, inclusive do novo coordenador. Nenhuma unit foi instalada ou iniciada. A ADR-018 registra o `RoleProfileV2` necessário, com quatro papéis e os dois helpers do coordenador, sem aceitar os serviços legados. Bootstrap, policy, manifests e testes devem mudar em conjunto antes do corte.

**Guard de rede pendente:** o produtor root-owned das duas allowlists e a política nftables V2 ainda não foram implementados. A validação do destino pelo código do dialer não é prova de contenção de rede pelo kernel.

**P2 de evidência anterior permanece:** falta executar os dois helpers e o entrypoint completo simultaneamente sob o argv produtivo restrito do Node. O novo teste TLS não fecha esse P2.

`systemd-analyze` não existe no macOS nem na imagem Node usada. Portanto não há prova de validação operacional das units ou de sua ordenação pelo systemd. Não houve consulta/mutação AWS, contato com endpoints Cloudflare reais, consumo/exclusão de eventos ou envio de emails neste incremento. Produção, ACK, exclusão e envio continuam fechados.

## Gates finais

- Node: 1.706 testes, 1.688 aprovados, 18 ignorados, nenhuma falha.
- Python final, após a correção do TTL: 469 testes, 463 aprovados, seis ignorados, nenhuma falha.
- Lint: sem erros, quatro informações preexistentes; typecheck e build aprovados.
- `py_compile` e `git diff --check`: aprovados.

[Manifesto de arquivos, logs e limites](witness-observer-backend-20261202-final.json).
