# Cliente FD33 para certificado SNS — 03/12/2026

O entry normal carrega configuração, FD33 e verificador somente quando o modo autenticado FD6 informa `certificateConfigured`. V7 e versões anteriores continuam sem carregamento do certificado. Recuperação não recebe o canal. Configuração fixa `posta-sns-certificate-config` e seu SHA são lidas com NOFOLLOW, owner/mode0400, inode, conteúdo e diretório revalidados durante uso; buffers e FDs são encerrados no close. O SHA do anchor é comparado ao FD5 efetivamente autenticado, junto de instalação/tenant/store/geração/época/policy. TopicArn vem da configuração de diagnóstico pinada; região deve coincidir.

O cliente envia protocolo fixo, sequência, requestId, URL e os três campos de sessão derivados da capability FD6 original, sem parâmetros de endpoint/CA/proxy. Recusa resposta com campos extras, sessão/URL/ID/ordem divergentes, base64 não canônico, tamanho superior20kB, timeout5s e EOF. A capacidade opaca confere FD33/dev/inode, material e sessão antes/depois de RPC e em cada uso do cache; clone não confere autoridade. O núcleo existente revalida PEM único, identidade, validade e assinatura RSA. O receiver não fornece PEM nem verifier.

`executeOperationalSnsVerification` mantém apenas o mutex do domínio durante o await: nenhuma transação SQLite ou scope de escrita fica aberto. FD7 concorrente recebe503 sem substituir o ownerFD6; erros/revogação não geram reserva. O handler fixo consume stageFD32, chama essa operação e continua sem capacidade de persistência/ACK. O mutex evita tratar atividade legítima concorrente como revogação do supervisor.

## Provas locais

- **7casos Linux Node22→FD33→Python service→TLS/RSA reais**, com CA e DNS exclusivamente de fixture: válido/cache (um GETTLS), troca da credencial pinada, revogaçãoFD6 duranteawait, sessão de resposta divergente, CA não confiável, URL de resposta divergente e EOF mesmo com certificado em cache. Todos terminal0;0reservas/ACK/envios (`log-1`). Não prova provisionamento ou peer produtivo.
- **25/25 Node22**: cliente/material, core SNS, legado SES e GET/u; alteração de bytes, inode, modo e pin; configuração/URL/canonicalização; RSA1/2 e shutdown (`log-2`).
- **6casos HTTP→FD32→main/RSA** repetidos depois da integração do mutex, terminal0 (`log-3`).
- `npm run lint` exit0 (somente6infos existentes), `npm run typecheck` exit0 (`logs4–5`).
- Primeira execução de pacote **24/25**, falha única pelo pin do lançador atualizado simultaneamente pela infra; compilação do entry na política restrita passou (`log-6`). A infra corrigiu o pin; rerun final **25/25 PASS**, exit0 (`log-7`).

Sem AWS, envio, alteração de gates ou ACK. `npm test` integral continua aguardando freeze coordenado. A prova systemdV8 e a identidade remota do helper são artefatos separados da infra; não são inferidas destes testes. Persistência SPOOL, replay main e barreira global continuam pendentes antes de qualquer2xx.
