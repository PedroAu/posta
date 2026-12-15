# Posta | Supervisor e primeiro teste no Amazon SES

**Story 1.1 em 14/12/2026. Produção permanece bloqueada.** O objetivo autorizado é um teste técnico para um único proprietário depois das validações. Nenhum envio, instalação de release, alteração de IAM ou migração de dados ocorreu nesta rodada. Horários de Brasília.

## O que a AWS mostrou

O [registro resumido](posta-ses-observacao-20261214.json) reúne somente os campos observados necessários para a decisão.

| Consulta de leitura | Resultado |
| --- | --- |
| Identidade da sessão | STS confirmou a conta esperada e o perfil de implantação. A identidade que transmitirá o teste precisa ser validada separadamente. |
| SES em Ohio às 20h53 | Acesso de produção e envio habilitados, estado HEALTHY. Limite de 50.000 mensagens em 24 h e 14 por segundo. Uso informado de zero nas últimas 24 h. Supressões de devoluções e reclamações habilitadas. |
| Domínio | rhcursos.com.br verificado para envio, DKIM ativo com estado SUCCESS. |
| Eventos | O conjunto posta-marketing publica DELIVERY, BOUNCE e COMPLAINT no tópico esperado. A conferência da assinatura confirmou HTTPS, caminho exato /webhooks/ses, envelope SNS e ausência de filtro. O endpoint público /api/health respondeu 200. Essas leituras não demonstram gravação de um evento real. |
| Supressão individual às 21h01 | GetSuppressedDestination para o único endereço aprovado retornou AccessDenied. Situação desconhecida. A consulta não altera supressões. Não se ampliou a permissão do perfil. |

O [host](../../infra/aws/posta-host.json) tem uma política candidata que nega envio à identidade compartilhada. Nunca atribuir poderes de envio ao perfil de leitura ou à identidade geral da EC2 para resolver esse bloqueio. A [permissão proposta](../../infra/aws/candidates/access/posta-owner-ses-test-20261214.json) destina-se apenas a uma função de teste separada, com credenciais temporárias e vencimento às 00h de 15/12. O [piloto](../piloto-rh-cursos.md) fundamenta o remetente provisório. O remetente efetivo precisa coincidir com o escolhido pelo proprietário e ser validado no serviço.

As [condições do SES](https://docs.aws.amazon.com/ses/latest/dg/control-user-access.html) e os [recursos de SendEmail](https://docs.aws.amazon.com/service-authorization/latest/reference/list_sesv2.html) orientam a revisão da política. A política isolada não cria a função, não limita permissões cumulativas e não assegura uma tentativa única. A aplicação exige o conjunto de configuração, que é opcional na [API do SES](https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_SendEmail.html).

## Integração verificada sem transmissão

O [coordenador](../../server/intake/operational-owner-ses-coordinator.mjs) associa o diagnóstico atual ao canal do remetente e à configuração do proprietário. O serviço separado confere a identidade temporária por STS. O coordenador não recebe a credencial de transmissão. O [canal privado](../../server/intake/operational-owner-ses-channel.mjs) consome uma única tentativa, usa desafio por sessão e confere a correspondência do recibo. A autorização, a sessão, o diagnóstico e a exclusão de alterações concorrentes são revalidados depois do desafio e antes da entrega do pedido ao serviço.

| Ensaio em Linux sem rede externa | Evidência |
| --- | --- |
| HTTP, FD7, coordenador, SQLite e serviço com transporte sintético | Os três [cenários](../../tests/operational-owner-test.test.mjs) passaram. Um sucesso gerou uma tentativa preparada antes do comando e um recibo confirmado. Uma resposta adulterada produziu estado incerto. A invalidação depois do desafio bloqueou a chamada. Nenhum dos três cenários gerou repetição. |
| Canal real entre dois processos, SDK, configuração e política | 29 testes passaram, sem omissões. O [teste FD34](../../tests/operational-owner-ses-channel.test.mjs) fragmenta a mensagem e simula perda do recibo num par de sockets Linux real. Separadamente, o [SDK](../../tests/owner-ses-runtime.test.mjs) assinou localmente pedidos STS e SES com dados fictícios em memória. Houve um único comando de envio mesmo com resposta 503. |
| Empacotamento | O pacote do coordenador manteve apenas crypto, fs, path, sqlite e util do Node. O empacotador do serviço SES tem testes próprios para rejeitar dependências alheias e separar o SDK do coordenador. |
| [Material temporário e FD34](../../tests/linux/run-owner-ses-material.py) | Dois processos sem privilégios executaram os carregadores operacionais com diretórios separados em memória e permissões de leitura específicas. O coordenador obteve só a configuração e o serviço recebeu a credencial fictícia. Uma chamada simulada, zero envios externos. O ensaio monta os descritores no lançador de teste e usa o mesmo UID nos dois processos. Ainda falta atestar as identidades distintas com o supervisor real. |

O primeiro ensaio completo sob UID sem privilégios foi recusado pelo preparador administrativo do banco sintético. A repetição usou o usuário padrão do contêiner isolado somente para a suíte com preparação administrativa. Os 29 testes de transporte e SDK rodaram sem privilégios. Ambos os ambientes usaram rede externa desabilitada e montagem do código em leitura.

O teste de material requer um contêiner descartável. No Mac desta integração, node_modules aponta para a árvore principal. O comando inclui essa montagem em leitura.

```sh
docker run --rm --network none --read-only --tmpfs /tmp:rw,nosuid,nodev --cap-drop ALL --security-opt no-new-privileges --mount "type=bind,src=$PWD,dst=/posta,readonly" --mount "type=bind,src=$(realpath node_modules),dst=$(realpath node_modules),readonly" -w /posta --user 65534:65534 --tmpfs /run/credentials:rw,uid=65534,gid=65534,mode=0700,nosuid,nodev,noexec node:26.14.0-bookworm python3 -I -B tests/linux/run-owner-ses-material.py
```

## Inicialização do supervisor e regressão

A verificação do [supervisor](../../scripts/posta-supervisor-bootstrap.py) passou a iniciar imediatamente e a conferir processos independentes em paralelo. As verificações de identidade de artefatos já medidos deixaram de copiar executáveis inteiros quando os bytes eram descartados. A medição inicial de conteúdo e as verificações de hash dos descritores vivos foram mantidas. A política e os artefatos usam a mesma captura verificada em cada inspeção.

As primeiras rodadas atingiram o limite de três segundos antes de concluir a verificação dos processos. Uma rodada com primeira inspeção em 252 ms ainda tinha zero dos seis serviços prontos. Uma rodada posterior detectou a mudança do conjunto durante a ativação e conteve a geração. Mesmo com a espera curta pela estabilização, a execução das 21h09 excedeu o limite em Linux local. Essas medições não identificam o comportamento da EC2.

Às 21h13, a consulta agrupada de propriedades permitiu identificar a recusa da inspeção global depois de 1.248 ms. Haviam chegado quatro serviços desde a leitura dos dois iniciais. O ensaio de autenticação passou a iniciar o supervisor, depois o coordenador e as três unidades de testemunho e, em seguida, a aplicação e o diagnóstico. Aguarda-se a API de sessão antes da prova HTTP. O ajuste se limita ao ensaio local.

Às 21h18 o primeiro ciclo levou 133 ms com zero dos seis serviços. A segunda verificação detectou em 911 ms que os processos da aplicação e de diagnóstico ainda não tinham os usuários esperados. A geração foi contida. A verificação preliminar passou a conferir a população dos grupos e as identidades de usuário e grupo em duas observações. Essa espera não emite sinal de saúde e termina dentro da janela de partida. A inspeção integral continua obrigatória.

O ensaio com a opção `--checkpoint-v4-auth` deve concluir login, sessão e saída, verificar a recusa de teste sem permissão e confirmar o encerramento. Um código 403 nessa configuração representa bloqueio intencional. Para reproduzir, com a imagem e os artefatos locais disponíveis, executar na raiz da integração.

```sh
POSTA_SYSTEMD_OFFLINE=1 python3 -B tests/linux/run-operational-v2-systemd-composition-fixture.py --checkpoint-v4-auth
```

**Resultado das 21h26.** O [registro do ensaio V4](posta-supervisor-v4-20261214.json) mostra a transição dos três processos para seus inicializadores em duas verificações. A falha de UID/GID não reapareceu nessas passagens. Às 21h25, duas consultas ao canal de controle retornaram ao supervisor, ainda com três das seis unidades validadas. O systemd encerrou o supervisor e um processo systemctl após vencer o intervalo de três segundos. A API não ficou disponível para a prova de login. Não há medição que atribua todo o intervalo a systemctl nem prova de que o mesmo ocorra na EC2. Foi retirado um ponto adicional de sinalização experimental que nem chegou a ser acionado. A versão final não tem ensaio V4 aprovado.

O próximo ensaio deve medir separadamente o tempo das consultas do supervisor ao próprio serviço, das consultas agrupadas das seis unidades e da inspeção das credenciais no Linux isolado. O perfil atual permanece fechado. Não ampliar o limite nem assumir uma confirmação de saúde sem inspeção.

Durante o desenvolvimento, `npm test` registrou 2.271 testes aprovados, 248 ignorados e zero falhas. As verificações de lint, tipos e build passaram. O lint apresentou seis mensagens informativas. Ao final, passaram os 176 testes Python do supervisor no Linux, 162 no Mac com 14 omitidos, e os dois testes do empacotador do remetente. O caso de troca de proprietário em arquivo sintético exigiu CHOWN no contêiner de testes com código em leitura e tmpfs privado. Os testes completos de autenticação do systemd são independentes dessas contagens.

## Limite operacional

O [processo instalado](../../scripts/posta-intake-coordinator-context.mjs) seleciona apenas o diagnóstico. A composição atual de [entrada de eventos](../../server/intake/operational-ingress-coordinator.mjs) ainda responde 503 sem recibo durável. A [ADR-017](../architecture/decisions/ADR-017-integracao-manutencao-v2.md) exige que descadastros, eventos e alterações de consentimento compartilhem a exclusão durante a transmissão. Os testes usam uma barreira controlada. Não há comprovação dessa exclusão no servidor.

Antes de liberar o teste, qualificar o remetente isolado no supervisor com verificação das duas identidades e do par FD34, garantir a conclusão do registro após o recibo sem perder a supervisão da geração, resolver o processamento durável e a reconciliação dos eventos e verificar a função de envio. Concluir também a [contenção e migração da fonte atual](posta-post-p1-operational-gates-20261204.md), validar o rascunho, a sessão, o consentimento e as supressões e testar a release no servidor. A [restauração das 03h04](posta-restauracao-isolada-20261214.md) não cobre alterações posteriores. Apenas um recibo real do provedor e a confirmação do destinatário distinguem aceitação de recebimento.
