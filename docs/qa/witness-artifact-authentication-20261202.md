# Autenticação Unix do observer de witness

Data: 2026-12-02  
Escopo: revisão independente dos scripts Unix do canal de observação de witness.

## Resultado

Sem P1/P2 identificados nos arquivos revisados:

- `scripts/posta-witness-observe-unix.py`
- `scripts/posta-witness-observe-peer.py`
- `tests/posta_witness_observe_unix_test.py`
- `tests/linux/run-witness-observe-unix-fixture.py`

## Evidência local

Teste unitário no host:

```text
python3 -m unittest -v tests.posta_witness_observe_unix_test
10 tests; 9 passed; 1 skipped (SCM_CREDENTIALS is Linux-only)
```

Ensaio Linux isolado, uma execução, com rede desabilitada e mounts somente leitura:

```text
docker run --rm --network none --workdir /workspace \
  -v "$PWD/scripts:/workspace/scripts:ro" \
  -v "$PWD/tests:/workspace/tests:ro" \
  node:22.23.5-bookworm \
  python3 tests/linux/run-witness-observe-unix-fixture.py \
    /workspace/scripts/posta-witness-observe-unix.py \
    /workspace/scripts/posta-witness-observe-peer.py
```

Saída observada:

```json
{"crossFd23Rejected":true,"fd24Frames":2,"fdPassingRejected":true,"peerTagRejected":true,"protocol":"POSTA_WITNESS_OBSERVE_UNIX_LINUX_FIXTURE_V1","uidsDistinct":true,"wrongUidRejected":true}
```

O container usou `--rm`; não ficou processo ou recurso de ensaio persistente.

## Revalidação do loader de artefatos do coordenador

A prova Linux/Node 22 do loader real foi revisada após a correção do wrapper de
handover. O loader agora consome o wrapper canônico já usado pelo pacote:
`{version, protocol, expectedDigest, publicKey, envelope}`. O ensaio positivo
aceitou a preparação e o entrypoint final; a contraprova `negative-pin` alterou
somente os bytes do pin FD25 root:root `0444` e foi rejeitada, mantendo os
artefatos de credenciais inalterados.

Hashes dos bytes finais registrados pelo gate:

```text
bundle:  27a36a736d8d740682c2b4031464f172700460f09c569b81d428405f572e8864
loader:  397d96beffde0d61d6c8ba9ca2e748336c0fd8f05de046c8203a5001013d5717
bootstrap: 64a07ae1355203c437c2dc0cab67adbeddde8c5a1e843c15e59c0331e8744cce
```

O especialista de implementação executou a prova Linux; a revisão independente examinou o contrato e seus limites. A prova aceita apenas Node `22.23.5`, usa o entrypoint com
permissões fechadas e não transforma o snapshot aceito em autoridade: o
resultado permanece sem marcação de bindings e com todos os gates de produção
falsos.

## Controles revisados

- Framing JSON canônico, protocolo e campos estritos; tamanho máximo de frame e deadline absoluto de 35 segundos.
- `SO_PEERCRED`/`SCM_CREDENTIALS` são conferidos antes do despacho e mantidos consistentes; credenciais truncadas, ausentes ou divergentes, `SCM_RIGHTS`, UID incorreto e tag incorreta são rejeitados.
- O servidor exige EOF do cliente e o cliente não faz retry; erro, timeout ou resposta perdida não é tratado como sucesso.
- O peer usa `PR_SET_PDEATHSIG=SIGHUP (1)` e valida o parent PID, reduzindo risco de processo órfão ou confused deputy.
- O caminho Unix e os campos `dev/ino` são revalidados antes/depois da troca; a ponte usa o FD 24, e tentativa pelo FD 23 é rejeitada.
- Configurações e helper são validados por proprietário, grupo, modo, `nlink` e estabilidade; os cenários testados recusam symlink e substituição do socket; isso não é prova universal de ausência de TOCTOU.
- O serviço fecha/latcha após erro e despacha no máximo uma operação por conexão.

## Limites da evidência

O fixture é sintético: UIDs/GIDs, arquivos de configuração, respostas e helper são criados para o teste. A execução comprova o protocolo e as rejeições observáveis no Linux, mas não comprova provisionamento real pelo systemd, credenciais de produção, autoridade DynamoDB, AWS, SES ou o corte de produção. Também não é evidência de que a composição operacional completa esteja ligada ao entrypoint final.

A revalidação do loader também é sintética e não comprova que os artefatos já
estejam instalados no servidor AWS. Nenhum recurso AWS foi alterado; a sessão
STS/deployer não estava disponível durante esta revisão.

## Fechamento do incremento

O serviço revalida deadline e identidade do socket após o handler: uma resposta tardia ou substituição do socket não é emitida como sucesso. Os dois cenários têm testes dirigidos. O callback síncrono ainda não é preemptível; o backend operacional deverá ter execução limitada.

O carregador fixo valida o wrapper de handover existente, planos anteriores e pendentes, bundles e chaves contra o pin externo FD25. O snapshot é imutável, mas não concede autoridade. A chave pública do observer e a chave que assina testemunhos possuem funções distintas; `observerKeyId` não é o digest da chave de assinatura do witness.

Gates finais: Node 1.700 testes (1.682 aprovados, 18 ignorados); Python 437 (431 aprovados, seis ignorados); lint sem erros e quatro informações; typecheck e build aprovados. O teste do empacotador preservou a política restrita de módulos. [Manifesto dos arquivos e evidências](witness-artifact-authentication-20261202-final.json).

A consulta STS local com o perfil `rhcursos-email-deployer` terminou com sessão expirada. Nenhuma identidade foi retornada; outras sessões de navegador não foram consultadas neste incremento. Isso não atualiza o inventário do servidor ou das filas.

Continuam pendentes o launcher real com FD24/FD25, backend autenticado de observação, provisionamento das credenciais, identidade host ligada ao executor, autoridade do spool, integração dos ingressos/SQS e contenção/recuperação AWS. Produção, ACK, exclusão e envio permanecem fechados.
