# Mediador V2 e despacho durável — 02/12/2026

Incremento compartilhado das Stories 1.1 e 0.2. O transporte, a Lambda candidata e o dispatcher agora usam o contrato do core principal V2. Esta evidência não instala o serviço, não libera a fila e não habilita envio.

## Contrato e autenticação

O protocolo expõe os oito métodos existentes do core: `reserve`, `confirm`, `observe`, `observeHead`, `discoverPrepared`, `claimCancellation`, `finalizeCancellation` e `installRecoveryBarrier`. Cada pedido vincula UUID, instalação, store, geração, época, versão do root e hash do registro de geração. A resposta vincula o UUID e o hash dos bytes exatos do pedido. Uma resposta de mutação é somente um recibo `UNCERTAIN`; confirmação exige observação explícita.

O transporte usa HTTPS com mTLS, valida o certificado do servidor, assina API/rota/método/hash do corpo com RSA-PSS e limita corpo e prazo. Não segue redirects nem repete chamadas. O handler valida conta, API, rota, certificado vinculado, assinatura e identidade antes de chamar o backend V2. O SDK tem uma tentativa e endpoint regional fixo. Perda de resposta fecha a instância; o resultado da gravação deve ser reconciliado.

A composição segue o [formato de evento HTTP API 2.0](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-develop-integrations-lambda.html). A implantação ainda deve configurar o [domínio mTLS e desativar o endpoint padrão](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-mutual-tls.html), conferir a política de invocação e publicar os artefatos vinculados. O handler local não comprova essas condições externas.

## Registro antes do despacho

O processo Python possui journal autenticado próprio e mantém o lock entre processos até o término do filho. Persiste `PREPARED` por arquivo temporário, `fsync`, substituição e `fsync` do diretório antes de iniciar o transporte. A resposta só é emitida depois de persistida. Falha de persistência, resposta perdida ou reinício preserva `UNCERTAIN`; o pedido não é redisparado automaticamente. Pedidos de leitura também não recebem respostas de cache como se fossem observações atuais.

Um journal ausente impede a inicialização operacional. A criação vazia exige provisionamento explícito separado. HMAC e lock protegem o registro local; não fazem dele autoridade de frescor nem comprovam contenção de outro processo.

O filho recebe somente um frame limitado com método e corpo. Origem, identidade e credenciais vêm de descritores herdados: 23–26 para configuração/chave/certificado/CA, 27 para o bundle e 28 para o executável Node. O launcher mantém abertos os arquivos validados e executa pelos descritores, com ambiente mínimo. O prazo abrange escrita em stdin, leitura de stdout/stderr e término do filho. Timeout encerra o grupo; em Linux, a morte do pai encerra o filho por `PDEATHSIG`.

## Recuperação

Continuações comparam a operação completa. `confirm` depende de `observe PREPARED`; `finalizeCancellation`, de `observe CANCELLING`. Uma barreira usa nova operação `checkpoint`, o mesmo head da operação incerta e uma relação persistida com ela. Só é permitida após observação explícita `UNCERTAIN`; seu recibo isolado não libera novas operações.

Uma operação descoberta remotamente e ausente no ledger recebe a relação persistida `adoptionOf`, vinculada à descoberta exata. Essa adoção permite observação e cancelamento explícitos, sem fabricar uma reserva local nem autorizar confirmação. Descoberta de operação já registrada usa o caminho local. A observação com posição/compromisso final também pode reconciliar uma reserva anterior ao despacho da confirmação; se a confirmação já foi registrada, exige os mesmos campos finais. O executor existente passou a reobservar `PREPARED` antes de solicitar cancelamento. Não se presume que ausência equivale a cancelamento.

Os testes unitários exercitam adoção após histórico anterior confirmado e reabertura do ledger. Isso não é prova de recuperação completa após restauração física: ainda falta a cadeia real executor → dispatcher, com journal SQLite, arquivos restaurados e identidade do supervisor. O limite atual de 4.096 registros no ledger também exige procedimento operacional de arquivamento/renovação antes de operação continuada; atingir o limite fecha o despacho.

## Validação

- **Dispatcher:** 15/15 testes Python, incluindo persistência antes do filho, falha antes/depois da resposta, dois reopens após `PREPARED`, lock entre processos, timeout, observação completa e adoção. Re-QA independente aprovou esse recorte e manteve a integração operacional pendente.
- **Linux/Node 22.23.5:** 52/52 testes dirigidos, zero skips, executados pelo orquestrador com UID/GID `1000:1000`, rede desabilitada, root filesystem e mounts de fontes somente leitura, `/tmp` descartável. Foram montados somente `server`, `scripts`, `tests`, `node_modules`, `package.json` e os artefatos sintéticos; `.env` e diretórios de dados não foram montados.
- **Integração em processos separados:** Python → bundle Node por FD → HTTPS localhost com mTLS real → runtime V2 → CAS simulado. Passou `reserve → observe PREPARED → confirm → observe CONFIRMED`; após perda de resposta de outra reserva já gravada, o ledger ficou `UNCERTAIN` e um novo processo recusou redispatch. O contador do servidor permaneceu em uma chamada para a operação perdida.
- **Regressão geral:** `npm test` executou 1.672 testes, com 1.654 aprovados, 18 opt-ins ignorados e zero falhas; `npm run test:python` executou 403 testes, com 399 aprovados, quatro ignorados e zero falhas.
- **Qualidade:** lint aprovado com quatro informações preexistentes, typecheck, build, `py_compile` e `git diff --check` aprovados. A suíte geral usou Node 25.8.1 no host, fora de `engines`; a qualificação dirigida de runtime está separada acima.

A fixture Linux reatribui os caminhos constantes do dispatcher a diretórios temporários; não comprova instalação em `/var/lib`, `/run/credentials` e `/opt/posta`, mounts systemd ou autenticação do futuro canal Unix. O processo de teste inicia como root apenas para preparar owners/modos e executa servidor e dispatcher como UID/GID 1000. O executável e o bundle são executados pelos FDs validados. A primeira repetição do orquestrador usou `/tmp` sem execução e foi recusada antes de chegar ao servidor; o ensaio passou após explicitar `exec` apenas no tmpfs descartável da fixture. Os bytes da aplicação não mudaram por isso.

Os testes usam somente dados e certificados sintéticos. O backend CAS simulado não comprova IAM nem durabilidade AWS. A revisão não concede aprovação de produção. Os contêineres nomeados e diretórios temporários do ensaio final foram removidos; o orquestrador verificou a ausência por `docker inspect` e filesystem.

Logs locais: `/tmp/posta-v2-dispatch-{node,python,lint,typecheck,build}-20261202.log`, `/tmp/posta-v2-dispatch-linux-final-20261202.log` e `/tmp/posta-v2-dispatch-integration-final-20261202.log`. Os manifests JSON com comandos, hashes e limpeza ficam nos mesmos nomes finais, com extensão `.json`. Esses logs são temporários; os hashes abaixo preservam a referência aos fontes.

Artefatos do ensaio: bundle `transport.mjs` de 31.209 bytes, SHA-256 `c2d68483279e1033c05d4f9a8599c5d74ba3c7df9d6f0d88346c288aa1449451`; Node 22.23.5 de 122.295.568 bytes, SHA-256 `bb71f797d1b3d156d012c59b152c413cf7d4940156cafcde28f1731201ceaf1c`.

Comandos dirigidos reproduzíveis em runtime compatível:

```sh
node --test tests/operational-v2-authority-protocol.test.mjs \
  tests/operational-v2-mediator-runtime.test.mjs \
  tests/operational-v2-mediator-transport.test.mjs \
  tests/async-commit-transaction-boundary.test.mjs \
  tests/intake-async-commit-executor.test.mjs
python3 -m unittest tests/posta_authority_v2_dispatch_openat_test.py
```

Para a prova em processos separados, empacotar `scripts/posta-authority-v2-transport.mjs` com esbuild (`bundle`, `platform:node`, `format:esm`, `target:node22`) e executar `tests/linux/run-authority-v2-dispatch-transport-fixture.py` somente no contêiner descartável, com `POSTA_NODE22` e `POSTA_BUNDLE` apontando para os dois artefatos. A fixture requer Python, OpenSSL, rede `none`, fontes somente leitura e tmpfs executável para as cópias sintéticas. Não é um comando de implantação.

## Estado externo e próximo elo

Em 02/12, `sts get-caller-identity` no perfil `rhcursos-email-deployer` retornou sessão expirada. Nenhuma observação de novembro foi promovida a evidência atual; não houve alteração AWS nem leitura/exclusão de mensagens reais.

O próximo elo reutilizará `async-commit-executor.mjs` e `operational-v2-mediator-runtime.mjs`. O bootstrap Lambda atual ainda termina em `closedBootstrap`; a seleção operacional precisa receber bindings e handover verificados e instanciar o runtime V2 existente. O broker e o peer Unix atuais usam contrato V1 posicional, que não pode ser tratado como alias dos oito métodos V2. A ponte autenticada para o dispatcher deve evitar ledgers concorrentes com funções sobrepostas.

Continuam pendentes o empacotamento e a seleção da Lambda operacional, a composição supervisionada com identidades separadas e canal local autenticado, a ligação ao executor/ingressos/SQS, o provisionamento administrativo real e as provas atuais de contenção e recuperação AWS. A entrada de descadastros não pode responder sucesso, e o consumidor não pode excluir mensagens, com base somente neste incremento. Produção e envio permanecem fechados.

## Bytes do incremento de transporte

Estes hashes preservam a prova anterior. As alterações posteriores de recuperação e executor estão registradas no [incremento seguinte](executor-dispatch-recovery-20261202.md).

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/operational-v2-authority-protocol.mjs` | `a01eed2913b8c4c07181340c109e73d64b20611d682575bfbcbcc9984dde9b42` |
| `server/intake/operational-v2-mediator-request-signer.mjs` | `0c6475d470a58989d5bea87437c9fb427c16d26c55e8a11668ff858193638fc5` |
| `server/intake/operational-v2-mediator-runtime.mjs` | `d4cf60c93927b5132b3725edf22331df4c6cfdff44135c830ce43b0387e51106` |
| `server/intake/operational-v2-mediator-transport.mjs` | `07f294a023898305c355979adc8acf7d43b4660c3655a72359132a4eb2e41c19` |
| `scripts/posta-authority-v2-dispatch-openat.py` | `0c02469ac6faa9069e219a3a904f2c203d63101d890a903fb70952552756bf18` |
| `scripts/posta-authority-v2-transport.mjs` | `8b2d9c7dd5374fe83c4ad559404cda1b585f1f3c7db06676412aa5611accef42` |
| `server/intake/async-commit-executor.mjs` | `5f812ebef5f0acfd1681d4cf97c7b9e22e579085b6f4f53663fe18d03e751f50` |
| `tests/operational-v2-authority-protocol.test.mjs` | `012d3f9c761ef1c4879334c6281c3980d8f5332f5f2f7211cc5233b6e1998842` |
| `tests/operational-v2-mediator-runtime.test.mjs` | `5ec02609ea6e06e17421b38783ed2c4a923ff619a363d511a74e114461876c95` |
| `tests/operational-v2-mediator-transport.test.mjs` | `0cf2ec623b4cb3292cbc6711a697eb351dfffb68132d3a19cb49943109863c35` |
| `tests/helpers/operational-v2-authority-fixture.mjs` | `e21d91b5ccbd14708bf5b1331bc348562c2db63a2aec200a150ef031ef30b405` |
| `tests/posta_authority_v2_dispatch_openat_test.py` | `d96961db3284e34896cfa2e599107d6aa84ab5e91fbfc8959c59716c5243722d` |
| `tests/async-commit-transaction-boundary.test.mjs` | `53335533a74ed7bd7618b0f76e6cc835b1a3d1743fe887847680e0ceaabba2ed` |
| `tests/intake-async-commit-executor.test.mjs` | `39947136e5191beb89bc93dd8ecd9a8f2b7500900354aa608cd7a0d3c531c12a` |
| `tests/linux/operational-v2-dispatch-server-fixture.mjs` | `ecb6e550e3ce93c0a03cfa65bc672ff6f48542cf53bdf1492a8539393d51d250` |
| `tests/linux/run-authority-v2-dispatch-transport-fixture.py` | `0585127dcfda80b6994af1ccbc134abf22c288e61a8b6f963812bc8b7c807c73` |
| `docs/architecture/decisions/ADR-018-autoridade-externa-frescor.md` | `d1d46c4d55ac0ec4182403bb57e3a1a1c205a07e34c42517588e56ab95a67525` |
