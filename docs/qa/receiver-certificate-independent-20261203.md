# Receiver e transporte SNS — QA independente, 03/12/2026

Revisão de candidatos locais; não autoriza tráfego público, ACK, persistência, agendamento ou envio. Snapshot em `receiver-certificate-independent-20261203-hashes.json`. Nenhuma fonte produtiva foi alterada pelo QA. A integração V7 do supervisor prossegue em outro recorte.

## Achado funcional aberto

**P2 — identidade textual válida no main é recusada pelo serviço de certificados.** `operational-main-coordinator-context-engine.mjs` aceita `[A-Za-z0-9._-]{1,128}` em installationId/generationId/epochId; `_config` de `posta-sns-certificate-service.py` exige UUID4 nesses campos. A configuração com installation-qa/generation-qa/epoch-qa falha antes de iniciar o serviço. O teste independente `test_configuration_accepts_existing_main_textual_identity` reproduz a recusa; log `/tmp/posta-qa-receiver-identity-before.log`. Encaminhado ao coordenador e responsável pelo candidato. Sessão local/boot permanecem domínios distintos; este achado não propõe alterar seus UUIDs.

## Evidências executadas

- **Python/Linux: 18/18 PASS, 6,385 s**, em container Node22.23.5-bookworm, rede externa desabilitada. Cinco testes independentes, quatro do serviço, seis do transporte e três do verificador do receiver. Log `/tmp/posta-qa-receiver-linux.log`.
- **Node22/Linux: 9/9 PASS, 0,636 s**, receiver HTTP e wire de staging. Log `/tmp/posta-qa-receiver-node22.log`.
- **Pacote/instalador: 4/4 PASS, 0,100 s**, execução local, incluindo bundle, módulos recusados, pins atuais e reserva FD32 sem sobrescrever descritor. Log `/tmp/posta-qa-receiver-package.log`.
- Após essas rodadas foi acrescentado o sexto teste independente de compatibilidade da identidade; seu resultado é **ERROR reproduzido**, descrito acima. Não apresentar os 18 testes anteriores como aprovação do conjunto atual de 19.

Os testes independentes verificam certificado com exatamente 20.000 bytes e recusa de 20.001; duas solicitações sequenciais com identidade e requestId ecoados; fechamento após indisponibilidade; recusa de frame acima de 2.048 bytes e pipelining antes de chamar o fetch; variantes de URL recusadas antes de abrir conexão; restauração do handler/timer SIGALRM e fechamento da conexão após timeout.

Os testes existentes repetidos exercitam TLS real em loopback com CA fixture: hostname e CA incorretos são recusados, assim como redirect. O caso de resposta parada é interrompido pelo deadline de cinco segundos. Isso não é consulta ao SNS da AWS, não valida a cadeia de certificados usada em produção e não demonstra um limite universal de resolução DNS sob todas as falhas de libc/kernel. O próprio mock de deadline do QA valida cleanup, não mede tempo de rede.

## Revisão da composição

O transporte monta o host fixo por região e exige path inteiro `SimpleNotificationService-…pem`; não aceita porta, credenciais URL, query, fragmento ou redirect. Usa CA padrão e hostname obrigatório, limita leitura a 20.001 bytes para detectar excesso e recusa codificação e comprimentos ambíguos. A entrada do serviço recusa overrides de CA, proxy e variáveis de credenciais AWS; logs de entrada encerram genericamente. O certificado retornado precisa ainda ser validado pelo coordenador para assinatura SNS.

Receiver: FD3 é listener herdado, FD32 é reservado antes da abertura dos arquivos e entregue pelo protocolo do supervisor. Launcher e verificador conferem artefatos, argv, identidade do processo, socket e units pinadas. Unit usa usuário próprio, PrivateNetwork, AF_UNIX, sem acesso aos bancos e sem credenciais AWS. Os wrappers de módulos do bundle são parte da composição com Node permissions e systemd, não uma prova isolada de contenção de código arbitrário.

HTTP continua fechado: limites de corpo, encoding e JSON são aplicados; body incompleto expira e outro pedido continua atendível. GET/POST de descadastro e SNS válido retornam 503; nenhum SubscribeURL é visitado. A marca de staging apenas vincula bytes completos do canal e não autoriza ACK, persistência, envio ou autenticação de SNS.

**Limite material:** o candidato SNS referencia `posta_sns_certificate_pair_peer.py` e FD33, mas esse peer e sua integração supervisor/coordenador não estão presentes no snapshot examinado. O serviço foi testado com socketpair e transporte local; não há prova de distribuição autenticada de FD33 nem vínculo operacional do hash de configuração ao main/sessão. Tampouco foi revisado um proxy público com precedência/normalização das rotas. Não confundir estes testes com a prova V7 do FD32 realizada separadamente pela infraestrutura.

## Escopo e pendências

Não foram executadas suites gerais concorrentes nem benchmark; os gates gerais do projeto ficam com a coordenação. Nenhuma ação anteriormente bloqueada por revisão automática foi repetida ou adaptada. Pendentes: corrigir identidade e reexecutar dirigido; completar/revisar FD33 e composição pinada; integrar proxy/receiver/main/spool/barreira/recuperação antes de ACK. AWS real, readiness operacional e AC9 não foram demonstrados neste recorte.

File List QA: `tests/qa_receiver_certificate_boundaries_test.py`, este relatório e seu manifesto de hashes.

## Complemento recebido no encerramento

Após capturar o snapshot e a falha, infraestrutura informou a correção de `_config` com a regex do main para os cinco identificadores; UUIDs de sessão local/boot foram preservados. O log `/tmp/posta-certificate-qa-fixed.log` registra 6/6 testes próprios PASS após a correção. O QA não reexecutou essa última rodada: autoria da execução é da infraestrutura. O manifesto original permanece histórico do achado; o hash atualizado do serviço e do log está em `postFixEvidence` no mesmo manifesto. A correção não supre o peer FD33 ausente nem concede aceite da composição.

**Re-QA final da correção:** após solicitação da coordenação, o QA repetiu os seis testes próprios no serviço corrigido: **6/6 PASS, 0,004 s**, log `/tmp/posta-qa-receiver-certificate-final.log`. Conferida a regex do main nos cinco campos e a manutenção de UUIDs na sessão. Achado P2 encerrado neste escopo; composição FD33 e demais limites continuam pendentes.
