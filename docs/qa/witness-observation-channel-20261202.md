# Canal V2 de observação de witness

Data: 02/12/2026. Escopo: protocolo, relay e cliente do canal FD24. Não inclui
loader de credenciais, instalação systemd, AWS ou integração no entrypoint do
coordenador.

## Testes dirigidos

```bash
node --test tests/operational-v2-witness-relay.test.mjs \
  tests/operational-v2-witness-channel.test.mjs
```

Resultado: `16/16 PASS`.

Os casos cobrem role/loader de argumento zero, IDs uint64 sem perda de precisão,
roteamento fixo main/DLQ, plano/challenge/sequence incorretos, replay de
challenge, single-flight, timeout absoluto, resposta tardia, mismatch de ID,
frame excedente, JSON com bytes após newline, fechamento com request pendente e
ausência de retry após incerteza.

O décimo sexto caso integra o cliente opaco ao relay com planos fixados e
observações assinadas para main e DLQ, concluindo a verificação criptográfica
somente no consumidor de teste; não cria uma capability de autoridade.

O empacotador restrito também passou o teste adicional
`test_witness_channel_and_signature_verifier_keep_the_restricted_bundle_policy`.
Ele empacota o cliente FD24 e o verificador de assinatura, confirma somente
builtins da allowlist e ausência de clientes DynamoDB/SQS/SES. A única alteração
de fonte associada foi renomear uma variável local `binding` para `planBinding`
em `captureSignedWitnessPlan`; canonicalização e allowlist permaneceram iguais.

## Revisão independente

- O protocolo aceita apenas `observe`, campos exatos, challenge base64url de 32
  bytes e contadores decimais limitados a uint64. `capturePlainData` rejeita
  proxies, accessors, protótipos inesperados e campos extras.
- A resposta exige envelope assinado com todos os gates falsos; a assinatura e
  a observação são validadas por formato, challenge, operação, kind e versão.
  O canal devolve dados ainda não verificados e não cria capability de autoridade.
- O relay não recebe endpoint ou credencial do coordenador: os observers e os
  planos são fixados no bootstrap. Falha de plano, replay ou sequência fecha o
  relay antes de nova chamada externa.
- O cliente usa somente FD24, verifica que o descritor é um socket não
  bloqueante e exige role Linux,
  `NODE_ENV=production`, UID/GID sem elevação, `SYSTEMD_EXEC_PID`, `INVOCATION_ID`
  e não aceita argumentos ou paths. Timeout, framing inválido ou resposta tardia
  marca incerteza, quebra o canal e não tenta novamente.

A prova de que o socket é AF_UNIX, de peer UID e da origem do descritor pertence
ao launcher/supervisor root; o cliente Node não autentica essas propriedades e
isso continua pendente no ensaio de processo Linux.

Esse teste de pacote não liga o canal ao entrypoint operacional nem comprova o
loader de credenciais, systemd ou implantação.

## Fixture Linux do canal

Execução independente em \`node:22.23.5-bookworm\`, com \`--network none\`, UID
do coordenador 1000, UID do relay 1001 e containers/processos temporários:

\`\`\`text
{"brokerFrameRejected":true,"fd23Bytes":0,"networkUsed":false,"node":"22.23.5","observationsVerified":2,"protocol":"POSTA_WITNESS_OBSERVE_CHANNEL_LINUX_FIXTURE_V1"}
\`\`\`

Artefatos empacotados:

\`\`\`text
client.mjs fb402c8cc3dfeccfbb4934a795bdb55036f9b703ad86000dc5ee3d49f432527c
relay.mjs  9bb702ed952aecf349906e9d0425f026ed5893ff0da724fc53a2fe510b9a75fd
\`\`\`

O fixture comprovou duas observações verificadas, FD23 sem bytes e rejeição do
frame do protocolo antigo. Os pins, testemunhas e respostas foram sintéticos;
isso não prova credenciais provisionadas, SCM_CREDENTIALS, peer UID ou
integração systemd. Containers, diretório temporário e cópias de dependências
foram removidos após a execução.

Não encontrei P1/P2 acionável nesta fatia. O canal ainda não deve ser ligado ao
entrypoint operacional sem o loader de credenciais fixo e a revisão do
launcher/supervisor.


## Reprodução do orquestrador e gates finais

O root também reproduziu o ensaio em Node 22.23.5, Docker `--network none`, com fontes do worktree montadas somente leitura e os bundles atuais construídos por esbuild. Exit 0, stderr vazio; marcador: duas observações verificadas, zero bytes no FD23 e frame de autoridade rejeitado no FD24. SHA-256 do cliente: `bb9044140eb68d2ebef65baba47670284e4088d021013296760c9e49fc1657fd`; relay: `838defc1b098aeffeeff46ab6ff44e340e581e2cd316c792d498d7d1a6d2f855`. Estes bytes foram construídos em paths do host; os hashes do build Linux independente do QA permanecem distintos e registrados acima.

`npm test`: 1.696 testes, 1.678 aprovados, 18 skips, zero falhas. `npm run test:python`: 426 testes, 421 aprovados, cinco skips. Lint passou com quatro informações preexistentes; typecheck, build e diff-check passaram. [Manifesto de fontes e resultados](witness-observation-channel-20261202-final.json).

O próximo gate exige launcher autenticado, pins/credenciais independentes e transporte HTTPS fixo. O relay atual é um núcleo de roteamento, não um serviço provisionado; o entrypoint operacional não foi conectado. Nenhuma mudança AWS ou ativação de envio foi executada.
