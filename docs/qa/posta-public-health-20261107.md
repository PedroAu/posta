# Verificação pública do Posta — 07/11/2026

Verificação somente de leitura, em 07/11/2026 por volta de 18:44 UTC, a partir da máquina local:

- O DNS de `posta.rhcursos.com.br` retornou endereços IPv4; a resposta HTTP identificou o servidor como Cloudflare.
- A conexão HTTPS para `GET /api/health` passou na verificação de certificado do cliente e retornou HTTP 200, JSON com `ok: true` e cache `DYNAMIC`.
- `GET /api/state` sem sessão retornou HTTP 401.
- Uma solicitação CORS de preflight a `/api/state`, com origem `https://example.invalid` e cabeçalho `x-posta-request`, retornou HTTP 403, sem os cabeçalhos `Access-Control-Allow-Origin` e `Access-Control-Allow-Credentials`.
- A consulta de identidade do perfil AWS `rhcursos` falhou com sessão expirada; nenhum comando foi executado no servidor.

Essas observações alcançam a borda pública e as respostas recebidas naquele momento. Não identificam a versão implantada nem comprovam estado da instância AWS, banco, isolamento, configuração de todos os caminhos de proxy/CORS, backup, entrada durável, envio ou entrega. O Posta não está liberado para produção por esta verificação.
