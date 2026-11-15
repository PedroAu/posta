# Diagnóstico da cadeia do certificado SNS — 12/11/2026

**Estado: pendente para produção.** O ingresso verifica formato PEM, nome, validade e assinatura da mensagem; essa verificação ainda não estabelece uma cadeia confiável para o certificado que assinou a mensagem. A [AWS recomenda validar essa cadeia](https://docs.aws.amazon.com/sns/latest/dg/sns-verify-signature-of-message.html). O certificado TLS do endpoint HTTPS e o certificado usado para assinar a mensagem são objetos distintos: verificar a conexão não demonstra, por si só, a cadeia do certificado de assinatura.

O [recuperador do SDK AWS para Java](https://github.com/aws/aws-sdk-java-v2/blob/master/services-custom/sns-message-manager/src/main/java/software/amazon/awssdk/messagemanager/sns/internal/CertificateRetriever.java) consulta a URL, analisa o certificado e verifica nome e validade. O trecho consultado não comprova que a cadeia do certificado de assinatura seja validada; não inferir que todo SDK AWS implementa ou dispensa essa verificação.

## Diagnóstico offline

O utilitário abaixo lê somente um PEM fornecido na entrada padrão; não acessa rede, não segue AIA, não autentica cadeia nem mensagem, e retorna `trusted: false` e `chainValidated: false` mesmo em caso de análise bem-sucedida. Ele imprime hashes DER, de sujeito e emissor, validade e contagem de esquemas AIA, sem exibir endereços do certificado. A amostra de teste é pública e sintética:

```sh
node scripts/inspect-sns-certificate-chain-input.mjs < tests/fixtures/sns-synthetic-cert/cert.pem
node --test tests/inspect-sns-certificate-chain-input.test.mjs
```

O certificado sintético não representa uma cadeia SNS real. Até esta data, os exemplos públicos consultados não produziram uma amostra SNS atual utilizável. Não consultar ou consumir mensagens reais da fila para preencher essa lacuna.

## Dependências antes da integração

1. Obter em ensaio sintético autorizado uma mensagem SNS e seu certificado real por HTTPS, arquivando amostra não pessoal e identificando por SHA-256 o certificado, a cadeia e a versão/região. Verificar o formato no runtime final, rotação e períodos de validade; não presumir que exemplos antigos permaneçam disponíveis.
2. Definir fonte administrativa separada e protegida das âncoras e intermediários, política de atualização e revogação, suporte a rotação e certificados históricos durante a retenção/replay; documentar ausência/expiração como condição de espera ou quarentena sem exclusão antecipada. Não usar âncoras recebidas na mensagem ou como parte do mesmo certificado não confiável.
3. Selecionar um validador completo de cadeia X.509 com versão, raízes, finalidade, tempo, extensões e tratamento de revogação explicitados e testados na imagem final. A verificação de assinatura entre dois certificados não constitui validação completa de cadeia. A [documentação OpenSSL distingue verificação de assinatura e de cadeia](https://docs.openssl.org/3.4/man3/X509_verify/) e explica [o papel de âncoras e intermediários](https://docs.openssl.org/3.4/man1/openssl-verification-options/). A disponibilidade de OpenSSL/raízes na máquina local não comprova sua presença na imagem ou no host.
4. Manter a busca do certificado limitada ao endpoint SNS regional validado. Não seguir automaticamente URI AIA/CRL fornecida pelo certificado: se uma atualização exigir rede, projetar origens permitidas independentes do payload, DNS/IP, redirecionamento, tamanho, timeout, concorrência e cache contra SSRF. Preferir materiais intermediários provisionados e atualizados por canal protegido, após confirmar que cobrem as cadeias reais e a rotação.
5. Exercitar cadeia válida real, raiz desconhecida, intermediário ausente/trocado, certificados não CA, nome/validade/extensões divergentes, rotação e indisponibilidade; falha operacional de confiança deve continuar temporária, sem ACK, exclusão SQS ou reclassificação como assinatura inválida. Validar separadamente os efeitos de mensagens históricas cujo certificado esteja expirado ou indisponível; não aceitar pelo timestamp da mensagem sem política e prova de tempo independentes.

Nenhum componente aqui habilita envio, entrada operacional, corte ou encerra a Story 0.2/1.1.
