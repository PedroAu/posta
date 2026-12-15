# Posta | Primeiro teste do proprietário em 15/12/2026

**O supervisor passou em Linux isolado. O primeiro teste continua bloqueado na instalação.** Pedro confirmou o mesmo endereço como remetente e destinatário. O rascunho privado tem limite de uma mensagem e não foi gravado na base operacional. Nenhuma mensagem transmitida, campanha iniciada, troca de base ou instalação de versão nesta rodada.

## Verificação na AWS

O [registro resumido](posta-ses-observacao-20261215.json) separa a sessão de implantação da identidade de transmissão. Horários de Brasília.

- Às 10h55min20s, em Ohio, o SES retornou `NotFoundException` para a consulta individual de `pedro@rhcursos.com.br`. O endereço estava ausente da lista de supressão da conta naquele instante, conforme o contrato de [GetSuppressedDestination](https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_GetSuppressedDestination.html). Consentimento, bloqueios locais e eventos posteriores ainda precisam ser conferidos no fluxo real.
- A consulta inicial foi recusada. A autorização de Pedro permitiu aplicar temporariamente apenas `ses:GetSuppressedDestination` na região. A [ação do SES](https://docs.aws.amazon.com/service-authorization/latest/reference/list_sesv2.html) foi concedida com recurso global, o que permitiria consultar outros endereços individualmente durante a janela de dez minutos. Apenas o proprietário foi consultado. Nenhuma listagem ou alteração de supressão ocorreu. A ausência da política temporária foi confirmada às 10h55min27s.
- Às 10h56min23s, o SES indicou produção habilitada, envio habilitado, estado HEALTHY, uso zero em 24 horas, limite de 50.000 por dia e 14 por segundo. O domínio estava verificado e o DKIM ativo com resultado SUCCESS. O destino dos eventos e a assinatura HTTPS do SNS correspondiam ao esperado. A gravação durável de um evento real segue pendente.
- A [proposta de permissão de envio](../../infra/aws/candidates/access/posta-owner-ses-test-20261215.json) está somente em arquivo e vence à meia-noite de 16/12 em Brasília. Limita endereço, região e uso de credenciais temporárias. A tentativa única depende também da aplicação. Não foi criada ou validada uma função remetente para a instalação.

## Supervisor

As [duas execuções anteriores à verificação da EC2](posta-supervisor-v4-20261215.json) corrigem a pendência do [ensaio de 14/12](posta-supervisor-ses-20261214.md). Durante a partida, os inicializadores trocam de identidade e criam processos breves. O perfil espera uma população estável para a inspeção integral. A política e os arquivos usam a mesma captura autenticada em cada inspeção. A transição para o processo definitivo ocorre após a resposta ao inicializador.

Durante as operações de sessão, o auxiliar da autoridade abre conexões temporárias no descritor 3. A inspeção verifica cada conexão observada com pidfd_getfd, identidade do socket, família, tipo, credenciais e destino. Exige o conjunto exato de descritores em repouso ao final. Os dois auxiliares compartilham um prazo de um segundo. Uma identidade ambígua falha. A janela de vigilância permanece em três segundos.

| Ensaio Linux sem rede externa | Rodada 9 | Rodada 10 |
| --- | --- | --- |
| Primeira inspeção | 43 ms | 35 ms |
| Seis serviços verificados | 1.464 ms | 1.388 ms |
| Login, sessão e encerramento | 200 | 200 |
| Senha incorreta e repetição de login antigo | 401 e 409 | 401 e 409 |
| Teste no perfil sem remetente | 403 | 403 |
| Perfil idêntico antes e depois | Sim | Sim |
| Encerramento intencional da aplicação | Processos encerrados, marcador de recuperação preservado | Mesmo resultado |

As rotas de revisão e aprovação continuaram em 503 nesse perfil fechado. Para reproduzir com a imagem local e os artefatos existentes, executar na raiz da integração.

```sh
POSTA_SYSTEMD_OFFLINE=1 python3 -B tests/linux/run-operational-v2-systemd-composition-fixture.py --checkpoint-v4-auth
```

## Serviço de envio

O [canal privado V2](../../server/intake/operational-owner-ses-channel.mjs) e o [serviço](../../scripts/owner-ses-runtime.mjs) mantêm os dois descritores após a entrega do pedido. O serviço libera os clientes AWS e não lê outro pedido. Isso impede que sua saída normal interrompa a gravação do resultado. As duas pontas precisam ser instaladas juntas. Uma interrupção antes da confirmação ainda pode exigir reconciliação. Não repetir uma tentativa incerta.

O [autenticador anterior ao exec](../../scripts/posta_owner_ses_peer.py) verifica as duas identidades Linux e a unidade, processo e invocação de cada lado. Reutiliza a troca de desafios com credenciais do kernel e a verificação de processo vivo. O [ensaio com dois processos](../../tests/linux/run-owner-ses-material.py) usa dois usuários sem privilégios, registros systemd e credenciais AWS sintéticos. O coordenador recebeu recusa do próprio Linux ao tentar abrir a credencial do remetente. O iniciador da prova usou um canal local descartável. O autenticador ainda não está ligado à inicialização da instalação.

- Os quatro cenários do descritor 34 passaram, com e sem usuários separados, em encerramento normal e em queda imediata do coordenador após o recibo. Na queda, o pai contou uma única chamada simulada e observou o remetente vivo por 1,25 s, seguido de encerramento controlado. Esse ensaio não inclui o diário nem recuperação após reinício.
- Em [cinco testes separados de HTTP e diário](../../tests/operational-owner-test.test.mjs), a aceitação simulada respondeu 201. Recibo adulterado, autorização revogada durante o desafio, confirmação perdida e falha do provedor responderam 503. A revogação impediu a chamada. A perda de confirmação preservou o estado aceito localmente. Em todos os casos, a repetição não gerou outra chamada.
- Linux isolado passou em 233 testes do supervisor, 33 do canal, diagnóstico, política e serviço SES, e dois de recusa de identidade do par. O subconjunto de 179 do supervisor já está incluído nos 233. Na máquina de desenvolvimento, lint passou com seis avisos informativos, tipos e build passaram. A suíte Node passou com 2.275 aprovações e 250 testes omitidos.

## Próxima decisão de produção

1. Validar no servidor o suporte e a permissão para pidfd_getfd. Qualificar um perfil com o par FD34, inicializadores fixados, credencial isolada e função exclusiva de transmissão. O [coordenador instalado](../../scripts/posta-intake-coordinator-context.mjs) seleciona apenas o diagnóstico.
2. Integrar a [entrada de eventos e descadastros](../../server/intake/operational-ingress-coordinator.mjs) ao registro durável e impedir que uma alteração de consentimento concorra com o envio. Hoje ela retorna 503 sem confirmação. A [ADR-017 em proposta](../architecture/decisions/ADR-017-integracao-manutencao-v2.md) descreve a proteção.
3. Confirmar a fonte atual, conter escritores e envios antigos, validar migração, recuperação e rascunho no Posta. A [restauração isolada de ontem](posta-restauracao-isolada-20261214.md) cobriu somente a cópia das 03h04. Separar as autorizações de operação no servidor e de permissão de envio da leitura de supressão já encerrada.
4. Após essas provas, validar a sessão, o destinatário e a elegibilidade no momento da tentativa única. Registrar o identificador real do SES e confirmar o recebimento. Campanhas ficam fora dessa autorização.

## Verificação executada na EC2 às 11h11

O [registro sanitizado da EC2](posta-ec2-supervisor-20261215.json) confirma uma única execução SSM autorizada por Pedro. A instância estava em execução e o agente SSM online. A resposta chegou às 11h11min26s com status Success, código zero e saída de erro vazia. O diagnóstico encontrou uma incompatibilidade.

| Consulta no systemd | Resultado |
| --- | --- |
| `posta.service` | Carregado e ativo. A saúde dos contêineres não foi medida. |
| `posta-coordinator-supervisor.service`, `posta-intake-coordinator.service`, `posta-application.service`, `posta-provider-diagnostics.service`, `posta-owner-ses.service` | Os cinco nomes retornaram `not-found` e `inactive`. |

O resultado `libc_pidfd_unavailable` indica que a biblioteca carregada pelo Python não expôs o símbolo pidfd_getfd. O diagnóstico parou antes de criar o filho e consultar o kernel. Portanto, a compatibilidade do kernel e a permissão da unidade real continuam em aberto.

O documento e a permissão temporária foram removidos. A ausência do documento foi confirmada às 11h11min31s. A ausência da política e a recomposição da lista original foram confirmadas às 11h11min35s. A estimativa compacta passou de 9.723 para 10.115 caracteres durante a concessão. Nenhum serviço reiniciado, dado da aplicação lido, banco migrado ou e-mail enviado.

### Escopo registrado

A [prova de compatibilidade](../../scripts/check_posta_supervisor_host.py) foi preparada e revisada localmente. Ela testa a duplicação de um socket criado pelo próprio processo em um filho descartável com identidade reduzida. Consulta somente Id, LoadState e ActiveState de seis serviços definidos no código. Não lê os descritores dos processos do Posta. Em Docker sem rede, a prova reconheceu a permissão presente e a ausente. O resultado das unidades foi nulo no contêiner sem systemd. O acesso do SSM não comprovaria os privilégios da unidade real.

| Artefato da execução | Valor |
| --- | --- |
| Documento sem parâmetros | `PostaSup-310cc982316b66f5` |
| SHA-256 do conteúdo | `310cc982316b66f5098a5a98b1835c4b458ad929d0b77c5eaf8e7ed29c7f327b` |
| SHA-256 do pedido de execução | `d5e2ee25ff4ab7d58f475897d4d25188c33e5d69ccf64445b17d56f4e30c70e6` |
| Janela | Até 15 minutos para a permissão vinculada ao documento e à instância. Comando único, limite de 25 segundos no agente. |

A execução conferiu o conteúdo publicado, limitou o pedido à versão 1 pelo hash e verificou a existência de um único comando no histórico. O SSM mantém histórico mesmo depois da remoção do documento.

### Correção local após a verificação

O [verificador](../../scripts/posta_supervisor_release_v2.py) usa a [chamada do Linux](https://man7.org/linux/man-pages/man2/pidfd_getfd.2.html) quando a biblioteca não disponibiliza a função. Aceita essa alternativa apenas nos ambientes Linux de 64 bits previstos nas tabelas [x86-64](https://github.com/torvalds/linux/blob/master/arch/x86/entry/syscalls/syscall_64.tbl) e [arm64](https://github.com/torvalds/linux/blob/master/scripts/syscall.tbl). O descritor permanece fixo em 3. Uma recusa não provoca nova tentativa. As conferências de identidade, tipo, credenciais e destino permanecem obrigatórias.

O [ensaio isolado do descritor 3](../../tests/linux/run-supervisor-helper-compat.py) ocultou somente a função da biblioteca e usou a operação real do kernel em uma conexão temporária do próprio teste. Com a permissão adequada, a verificação passou. Sem ela, a recusa foi preservada. Essa versão ainda não foi executada na EC2.

Ao repetir a composição completa, duas inspeções detectaram mudança dos processos durante a inicialização aos 309 e 469 ms do ciclo. A unidade exata não foi identificada. O supervisor agora observa a chegada do pedido inicial do coordenador antes de contar as amostras de estabilidade. Após consumir o pedido, desativa essa observação para não aguardar uma segunda mensagem durante a validação. A sondagem não consome o pedido nem concede autorização. O limite de espera, a inspeção completa e a recusa de mensagens inválidas permanecem.

A suíte Python na máquina de desenvolvimento aprovou 802 casos e omitiu 213. Os dois [testes do diagnóstico](../../tests/check_posta_supervisor_host_test.py) foram adicionados depois e passaram separadamente.

### Resultado da versão corrigida

As [duas execuções finais em Linux sem rede externa](posta-supervisor-pos-ec2-20261215.json) confirmaram os seis serviços em 1.359 ms e 1.163 ms. A imagem de composição disponibiliza a função da biblioteca. A alternativa para a EC2 foi exercitada separadamente no ensaio do descritor 3. Os resultados da versão anterior estão separados no registro.

Nas duas execuções, login, consulta de sessão e saída retornaram 200. Senha incorreta retornou 401 e repetição de login revogado, 409. O teste sem remetente autorizado retornou 403 e as rotas de campanha permaneceram em 503. O encerramento intencional da aplicação terminou os processos do grupo e preservou o marcador de recuperação. Os 240 testes Linux relacionados ao supervisor passaram. Na máquina de desenvolvimento, o subconjunto de 184 testes teve 170 aprovações e 14 omissões.

A verificação autorizada na EC2 terminou antes desta correção. A próxima validação no servidor deve usar a versão corrigida com o perfil de serviço efetivo e verificar a operação com as permissões desse perfil. Repetir o documento anterior resultaria na mesma limitação da biblioteca. O serviço antigo deve continuar preservado até a validação da instalação e do procedimento de migração.

## Verificação de compatibilidade na EC2 às 12h01

A [verificação complementar](posta-ec2-compat-20261215.json) executou uma vez o [documento fixo](../../scripts/prepare-supervisor-compat-probe.py) no servidor do Posta em Ohio. O serviço temporário operou com rede privada e sockets Unix, usando apenas o processo filho criado pela prova. A mesma função de duplicação usada pelo supervisor obteve uma cópia do socket esperado pela chamada nativa do sistema. O retorno foi `syscall_verified`. A observação anterior de que a biblioteca não expõe a função continua válida.

A AWS confirmou o término às 12h01min57s de Brasília. O documento foi removido às 12h02min03s e a permissão temporária às 12h02min07s. A lista de políticas da função voltou ao estado anterior. A verificação não consultou a base nem reiniciou a aplicação. A identidade do par nomeado, a inicialização dos serviços, as credenciais do remetente, a gravação dos eventos e a recuperação ainda precisam de comprovação conjunta. O retorno incluiu `productionReady: false`.

## Validação integrada antes da publicação

- Na máquina de desenvolvimento, lint com seis avisos informativos, tipos e build passaram. Node passou em 2.280 testes, com 251 omitidos. Python passou em 811, com 213 omitidos. As duas suítes Python alteradas pela integração foram novamente verificadas com 42 aprovações e cinco omissões.
- Linux Node 26.14.0 sem rede externa passou em 36/36 testes de login, credenciais e tentativa do proprietário. O caso de descadastro durante o desafio bloqueou a chamada ao provedor simulado. A seleção da instalação de produção permanece fechada.
- A divisão dos testes Node do GitHub contempla os 384 arquivos locais uma vez cada. Os 17 novos arquivos que usam a preparação administrativa da base rodam em um grupo separado dentro de contêiner Linux isolado. A execução desse grupo no GitHub precisa ser conferida no commit publicado.
