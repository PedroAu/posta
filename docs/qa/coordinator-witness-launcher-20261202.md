# Inicialização do coordenador com testemunhos V2

Data: 02/12/2026. Stories 1.1 e 0.2. Estado: integração local candidata; produção e envio fechados.

## Implementação

O launcher não-root, com fontes protegidas e selecionadas por hash, passa FD23 para autoridade, FD24 para observação e FD25 para o hash público externo do anchor. O pin em `/etc/posta/intake/posta-authority-v2-anchor.sha256` exige proprietário/grupo root, arquivo regular sem links, modo 0444 e exatamente uma linha SHA-256. O Node recebe somente o descritor; não ganha acesso à árvore `/etc`.

O peer e seu core possuem hashes próprios em credenciais 0400. A unidade candidata carrega os onze artefatos públicos V2, a configuração Unix e os hashes; o instalador confere os hashes exatos da unidade e do launcher. Isso não provisiona endpoints, tokens, pin ou serviços no servidor.

A inicialização real `scripts/posta-intake-coordinator-context.mjs` agora carrega os artefatos fixos e consulta main/DLQ antes de abrir o contexto JavaScript do spool. A sessão gera desafios novos, verifica assinaturas, pins, plano, operação e estado RESOLVED/PENDING e conserva um limite monotônico por sessão. O launcher ainda abre o descritor do spool antes do exec; a afirmação acima se refere ao contexto e não à abertura do arquivo pelo launcher. Um par parcial não é publicado. Erro ou resultado incerto fecha a sessão sem repetição automática. O desligamento durante a inicialização drena a consulta e impede prosseguir para o contexto do spool.

O resultado é dado autenticado, sem capability de autoridade. Não satisfaz contenção, journal, autoridade própria do spool, recuperação ou autorização de envio. A observação registrada não é uma afirmação permanente de frescor.

## Correções verificadas

- As fontes são duplicadas para descritores altos antes do remapeamento. Os canais antigos são fechados antes de instalar FD23/24/25; o fechamento posterior não destrói os novos canais.
- O endpoint do socket usado pelo filho também é duplicado antes do fork, evitando colisão ao instalar seus descritores privados.
- Falha na inicialização ou exec termina os helpers já iniciados em ordem reversa, com SIGKILL e waitpid.
- O magiclink kernel-owned `/proc/self/exe` é aberto sem O_NOFOLLOW, que causava ELOOP no Linux. A seleção de release e a identidade/bytes do executável continuam verificados; os caminhos normais permanecem sem seguir links.
- A fixture comum foi alinhada ao handover anterior assinado. Assim o carregador e as respostas assinadas usam o mesmo plano, sem corrigir apenas o lado consumidor do teste.

## Evidências e alcance

Os 26 testes Node dirigidos passaram, incluindo assinatura inválida no segundo testemunho, resposta assinada repetida com desafio antigo, regressão de versão, resolução pela barreira e desligamento durante uma consulta. O empacotamento do entrypoint real preservou a política restrita de módulos.

Os dez testes Python do launcher passaram. A regressão executa o remapeamento real com descritores de origem em FD23/24/25; os starters e exec são substituídos no teste para inspecionar os descritores resultantes. Não é uma inicialização completa de produção.

O especialista de implementação executou os ensaios Linux e o QA repetiu independentemente o ensaio peer/pin. Imagem `node:22.23.5-bookworm`, ID observado `sha256:7c400d78797d8cbe3f6bb21d2227b86af4cd24b0014cc9f62ff989cc16de988e`, rede desabilitada, workspace somente leitura:

```sh
docker run --rm --network none --pids-limit 128 \
  --mount type=bind,src="$PWD",dst=/workspace,readonly \
  node:22.23.5-bookworm python3 \
  /workspace/tests/linux/run-intake-coordinator-witness-launcher-fixture.py \
  /usr/local/bin/node /workspace/scripts/posta_intake_coordinator_openat.py \
  /workspace/scripts/posta-witness-observe-unix.py \
  /workspace/scripts/posta-witness-observe-peer.py
```

Resultado:

```json
{"fd23Untouched":true,"fd24Frames":2,"fd25RootPin":true,"nodeNonRoot":true,"peerAndCoreHashPinned":true,"protocol":"POSTA_COORDINATOR_WITNESS_LAUNCHER_LINUX_V1","rootOwnedSources":true}
```

Esse ensaio usa o starter real do peer e mapeamento manual dos descritores para um programa Node de inspeção sem o argv produtivo `--permission`; não executa o entrypoint completo nem valida assinaturas pelo novo fluxo de inicialização. A validação criptográfica integrada foi executada nos testes Node dirigidos. O teste separado do remapeamento real foi executado em Linux assim:

```sh
docker run --rm --network none --pids-limit 128 --user 1000:1000 \
  --tmpfs /work:uid=1000,gid=1000,mode=0700 --env TMPDIR=/work \
  --mount type=bind,src="$PWD",dst=/workspace,readonly --workdir /workspace \
  node:22.23.5-bookworm python3 -m unittest \
  tests.posta_intake_coordinator_openat_test.IntakeCoordinatorOpenatTest.test_descriptor_exec_uses_minimal_environment
```

Revisão independente: PASS scoped para a sessão/lifecycle e o código do launcher. Permanece P2 de evidência para a composição simultânea dos dois helpers e entrypoint completo sob o argv produtivo `--permission`; a fixture Linux também ainda exige execução manual. Isso não substitui prova de systemd real, integração ponta a ponta, AWS ou corte. Esse P2 permanece aberto para o ensaio da composição com o backend V2, antes do corte.

## Próxima dependência operacional

Falta o backend observer V2. A ADR-018 agora diferencia FD24 privado e listener systemd FD3. O observer deverá executar TLS/HTTP no próprio processo principal e usar dois dialers separados, cada um limitado ao destino fixo main ou DLQ. O dialer V1 atende somente um destino e sua verificação PID==MainPID impede delegar TLS a um filho.

Também faltam provisionamento de Access/endpoints/credenciais, integração ao supervisor, identidade host ligada ao executor, autoridade do spool, ingressos/SQS e comprovação de contenção/recuperação na AWS. Nenhuma consulta ou mutação AWS foi executada neste incremento. A observação anterior de sessão CLI expirada não foi revalidada aqui.

## Gates dos arquivos finais

- `npm test`: 1.706 testes, 1.688 aprovados, 18 ignorados, nenhuma falha.
- `npm run test:python`: 439 testes, 433 aprovados, seis ignorados, nenhuma falha.
- `npm run lint`: sem erros, quatro informações preexistentes.
- `npm run typecheck` e `npm run build`: aprovados.
- `git diff --check` e correspondência dos hashes do instalador: aprovados.

[Manifesto de fontes e logs](coordinator-witness-launcher-20261202-final.json). As evidências ignoradas por plataforma não foram convertidas em sucesso.
