# Cliente FD33 SNS — QA independente, 03/12/2026

**Resultado funcional: 20 casos PASS, sem defeito confirmado neste recorte.** O resultado cobre o cliente, os contratos e o comportamento de cache/fechamento em laboratório. Não é aceite de produção, systemd V8, persistência, ACK ou envio.

## Execução

Node22.23.5/Linux em container, fontes readonly, rede externa desabilitada, limite 32 PIDs; testes dirigidos em série. Nenhuma fixture systemd V8 foi iniciada por este QA e nenhuma ação anteriormente bloqueada pela revisão automática foi repetida ou adaptada.

- **8 casos próprios**, `/tmp/posta-qa-sns-fd33-protocol.log`: FD33 Unix real, peer sintético. Sequência trocada, requestId trocado, campo extra, base64 decodificável mas não canônico, certificado de 20.001 bytes, status unavailable, segundo pedido concorrente e abort durante espera. Todos PASS, zero reservas/ACK/envios.
- **7 casos TLS/RSA existentes repetidos**, `/tmp/posta-qa-sns-fd33-tls.log`: válido/cache com um único GET, troca de credencial pinada, revogação FD6 durante await, sessão divergente, CA não confiável, URL de resposta divergente e EOF mesmo com cache. Todos PASS. TLS e RSA reais, mas CA e DNS são da fixture e o peer não é atestado pelo supervisor produtivo.
- **5 casos de contrato/material/core**, `/tmp/posta-qa-sns-fd33-core.log`: PASS em 0,332 s. Pin de bytes/inode/modo, clone recusado, configurações e URL, canonicalização, RSA v1/v2, identidade do erro legado, snapshot dos bytes e fechamento durante await.
- Biome do helper próprio: PASS. Gates gerais lint/typecheck/npm test continuam com a coordenação; não foram repetidos neste recorte.

## Novas provas funcionais

O peer sintético lê o pedido efetivamente emitido pelo cliente e responde alterando somente o campo do cenário. Respostas inválidas fecham a capability; nova tentativa é recusada. No caso concorrente, o segundo pedido falha enquanto o primeiro continua e retorna exatamente os bytes esperados; a capability permanece válida. O abort fecha o canal, sem reservar operação. A fixture usa contexto V3 privado e sessão FD6 original; não fabrica uma capability com objeto simples. Os testes não leem nem alteram o ledger interno de captura.

## Revisão dos vínculos

O material confere configuração canonicalizada, SHA, owner/modo0400/nlink, inode e conteúdo; diretório e entradas são rechecados durante uso e fechados ao invalidar. A instalação do canal compara o SHA com o anchor efetivamente autenticado pelo contexto, além de instalação/tenant/store/geração/época/policy. Região deve coincidir com o diagnóstico; TopicArn vem da configuração capturada do diagnóstico, que valida conta/região/subscription e fica congelada. Isso depende da composição produtiva carregar os materiais administrativos pinados; o helper de fixture não prova sua distribuição.

O canal exige o FD33 socket com dev/inode fixos e sessão derivada da capability FD6 original com certificateConfigured. RequestId aleatório, sequência, URL, protocolo e sessão devem coincidir na resposta. Limites de request2048/response32768/certificado20000, framing de uma linha e base64 canônico são conferidos. Timeout de cinco segundos e abort são verificados no loop; EOF ou bytes inesperados fecham o canal.

A URL transmitida tem host SNS regional e path permitido, sem endpoint/CA/proxy selecionável pelo pedido. O núcleo SNS normaliza a URL com `new URL` antes de passá-la ao transporte; portanto a restrição é sobre o destino/URL canônica, e não uma afirmação de igualdade byte a byte da string bruta SigningCertURL com sua forma canônica. A resposta FD33 deve ecoar a URL exata enviada. TLS com CA/hostname/redirect pertence ao helper e foi exercitado na fixture; o núcleo ainda exige um único PEM canônico, nome esperado do certificado, validade e assinatura RSA. O PEM isolado não é uma prova de cadeia independente da origem TLS confiável.

Cada uso do verifier operacional, inclusive cache, revalida origem antes e depois. O teste de EOF com cache demonstra que a presença de chave em memória não mantém uma capability utilizável após perder o canal. Erros de transporte/configuração são indisponibilidade; `InvalidSnsMessageError` continua compartilhado com o legado e identifica envelope/assinatura inválidos. O handler fechado conserva503 em ambos os casos e só publica diagnóstico sanitizado, sem corpo/token/certificado.

O mutex do domínio é adquirido antes do primeiro await e liberado em finally; a verificação SNS não abre transação SQLite nem scope de escrita. A fixture TLS repete a recusa503 de consulta FD7 concorrente, sem revogar a sessão legítima do primeiro pedido. O entry carrega certificado somente no ramo normal com certificateConfigured, ingress e diagnóstico; o ramo recovery não o carrega e V7 permanece sem o cliente.

## Snapshot e limites

Os **20 arquivos** do manifesto de handoff `sns-certificate-client-fd33-20261203-hashes.json` coincidiram no início e no fim da revisão. O manifesto independente preserva esses hashes, helpers próprios e logs. Nenhuma fonte produtiva foi alterada pelo QA.

Permanecem separados: identidade remota e distribuição FD33 em systemd V8, validação de todo o proxy público, configuração/CA efetiva no host e AWS real. Não houve envio, entrega, escrita no spool, replay main nem barreira global demonstrados. ACK/2xx e AC9 permanecem pendentes.

File List QA: `tests/helpers/qa-sns-certificate-channel-child.mjs`, `tests/linux/run-qa-sns-certificate-channel.py`, este relatório e `sns-certificate-fd33-independent-20261203-hashes.json`.
