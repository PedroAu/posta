# Posta | Pacote local de metadados do host pós-P1

`executionReady: false`. Candidato local para revisão independente. O pacote fecha os bytes do documento e do inventário permitido. Nenhuma consulta AWS/SSM, instalação, conexão ao host, leitura do SQLite ou backup foi feita nesta preparação.

## Bytes para revisão

| Artefato | Valor |
| --- | --- |
| [Documento SSM](../../infra/aws/candidates/post-p1/host-metadata-document.json) | 37.338 bytes, SHA-256 `74c90b1a2a70f19b0d687a898b6590ffbca91a31a18fb18579e0cf86ff4562b9` |
| [Manifesto](../../infra/aws/candidates/post-p1/host-metadata-manifest.json) | Nome candidato derivado do hash, ARN pretendido e os três hashes revisados |
| Bundle descomprimido | SHA-256 `0bfe672647f6d538674611a05bfc48b16ac71f9cf3d214a2b753c991b46ac6f9` |
| [Gerador](../../scripts/build-post-p1-host-metadata-package.py) | Verifica os bytes originais antes de empacotar e verifica o candidato gravado por padrão |

O documento usa um único plugin `aws:runShellScript` condicionado a Linux, com um comando fixo, sem parâmetros ou interpolação SSM. O Python isolado verifica o hash do bundle com descompressão limitada ao tamanho esperado mais um byte, e verifica cada fonte antes de compilar. Ele invoca somente `post_p1.collect(inventory, p0)` e a projeção sanitizada. O caminho de produção é fixo em `/opt/posta/data` e `/proc`. O invólucro limpa o ambiente herdado, usa caminhos fixos e suprime stderr. A execução é limitada a 180 s com até 5 s de graça para término antes de SIGKILL. O plugin tem limite de 200 s. Os clientes Docker/systemd usam limites individuais e limpeza próprios. O limite do wrapper não garante término imediato de um processo Linux preso em I/O do kernel.

A saída normal é uma linha JSON ASCII de até 18.000 bytes, incluindo LF. Um erro do coletor ou timeout produz diagnóstico genérico e saída diferente de zero quando o wrapper consegue concluir. Status de erro do agente, saída ausente, truncada, inválida ou parcial bloqueiam o uso da evidência. Os campos `ready`, `migrationSourceEligible` e `sendPermitted` permanecem falsos mesmo com sucesso do comando. O coletor mede estatísticas do DB/WAL/SHM, duas observações das identidades relevantes, mounts, unidades, processos e FDs por metadados. Os gates efetivos de envio ficam indisponíveis. O [contrato revisado do coletor](post-p1-host-collector-local-20261204.md) descreve as projeções e limites herdados.

## Evidências existentes

- O [preflight de 14/12](post-p1-readonly-preflight-attempt-20261214.md) já concluiu a página prevista de metadados S3. A [restauração isolada da versão selecionada](posta-restauracao-isolada-20261214.md) já conferiu integridade e catálogo da cópia. Reaproveitar os registros para o mesmo objeto e versão.
- A [sondagem complementar de 15/12](posta-supervisor-ses-20261215.md#verificação-de-compatibilidade-na-ec2-às-12h01) já confirmou a disponibilidade da operação do kernel em um processo sintético na EC2. Usar seu resultado para esse requisito de compatibilidade.
- A revisão do checkout encontrou o pacote de [preflight AWS](post-p1-aws-readonly-preflight-package-20261204.md) e os documentos de P0, restauração e compatibilidade. O inventário pós-P1 completo dos três coletores fixados permanecia sem documento fechado ou execução registrada. Se houver execução aprovada com os mesmos coletores, alvo e escopo e com a evidência ainda adequada ao corte, reutilizar o resultado.

## Decisões para revisão

1. Conferir identidade STS e o alvo EC2/SSM em Ohio, confirmar host online, compatibilidade do Python/GNU timeout e capacidade IAM atual. Em 14/12, 12 políticas inline na role ocupavam **9.723/10.240** caracteres compactos, com folga de **517**, e a leitura informou **0/20** políticas gerenciadas anexadas. A concessão de resumo expirava naquela noite, mas seu documento permanecia anexado. O pacote anterior de restauração mediu 10.119 caracteres durante uma concessão temporária e registrou a remoção dessa concessão. Ler de novo nomes, conteúdo e contagem após autorização de leitura. Comparar política gerenciada restrita, role separada com trust restrito e eventual remoção de recursos antigos em pacote próprio. O manifesto não assume espaço inline.
2. Aprovar separadamente os bytes e prazos de Publisher e Runner, a criação do documento e uma invocação. Após aplicar a permissão Publisher aprovada, exigir `InvalidDocument` em `DescribeDocument` e `GetDocument` no nome exato. Bloquear em `AccessDenied`, colisão ou resposta incerta. Publicar somente a versão 1 do documento revisado e comparar os bytes lidos, nome, versão e hash AWS antes de preparar o pedido final. O hash AWS só pode ser fixado a partir dessa leitura. Limitar o pedido à instância exata, versão 1, hash AWS e execução única, sem parâmetros, `Targets`, S3 ou CloudWatch como destinos de saída.
3. Fixar a retenção antecipadamente. A proposta local é guardar o JSON bruto apenas em journal privado modo 0600 com acesso do operador, guardar no repositório apenas a interpretação sanitizada e agendar revisão do journal bruto em 30 dias, preservando evidência vinculada a incidente ou decisão pendente. Conferir, com autorização própria, a retenção do histórico e saída do SSM e os registros locais do agente; remover um documento não apaga seu histórico. Os artefatos e o staging P1 exigem decisão separada de conservação ou remoção.
4. Interpretar o inventário no contexto do corte. Um comando com sucesso precisa de duas identidades coerentes e visibilidade suficiente dos escritores; deriva, erro ou ausência de processo numa observação parcial deixa o ponto em aberto. Usar o retrato para montar uma janela de quiescência e revalidar identidades nessa janela. A passagem do POST proprietário de 503 para o fluxo real depende também de origem elegível, aprovação da rota V0 e da instalação do par de serviços, contenção de consentimento, credencial exclusiva do remetente, tentativa única e reconciliação do resultado e eventos. O documento apenas fornece insumos para o corte. O [mapa de gates](posta-post-p1-operational-gates-20261204.md) mantém a autorização separada de alteração IAM, instalação, migração e envio.

## Verificação local

```sh
python3 -B scripts/build-post-p1-host-metadata-package.py
python3 -B -m unittest tests.post_p1_host_metadata_package_test tests.post_p1_host_collector_test tests.source_p0_metadata_test tests.posta_host_inventory_test -q
```

47/47 testes focais em Python 3.14.6. A geração usou zlib 1.2.12. A verificação exige coincidência byte a byte mesmo quando executada em outro ambiente. Os testes comprovam os hashes fixos, a forma de um plugin Linux, a sintaxe do shell e a sintaxe Python 3.9 dos fontes/loader, além de validar sucesso, adulteração e rejeição por tamanho usando fontes sintéticas. A invocação do plugin, o timeout do agente e o comportamento do kernel no host seguem sem ensaio para este documento.

## Proposta de execução única em 15/12 às 16h38

O preflight de leitura confirmou a função `rhcursos-email-deployer`, a conta e a instância Linux do manifesto, ligada e online no SSM 3.3.5390.0. O resumo da conta retornou `AccessDenied`. Duas listagens completas idênticas, com leitura das 12 políticas inline, mediram 9.723 caracteres compactos. O [limite publicado pelo IAM](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_iam-quotas.html) é de 10.240 por função. A estimativa de espaço é de 517 caracteres. Não se solicitou nova permissão de resumo nem nova leitura de S3.

Usar uma única política inline inédita de nome aleatório, comprovadamente ausente, com duas versões sequenciais. Ambas expiram no mesmo instante UTC, 15 minutos a partir do início da concessão. Nenhuma política preexistente é modificada. Permissão gerenciada, outra função com relação de confiança e remoção de políticas antigas são dispensáveis se a medição se mantiver. Se faltar espaço, interromper.

| Artefato | Caracteres compactos | SHA-256 do arquivo com LF |
| --- | ---: | --- |
| [Publicar, ler e apagar o documento](../../infra/aws/candidates/post-p1/host-metadata-publisher.json) | 371 | `d99e0e485804098d60d459fed0c2c32aa9c64721ecba05daee8af42678845756` |
| [Executar, ler e apagar](../../infra/aws/candidates/post-p1/host-metadata-runner.json) | 434 | `8358aeacf39254073474068e287d71162304c6d661da6e95b25ce1676ea18787` |
| [Pedido único](../../infra/aws/candidates/post-p1/host-metadata-request.json) | 334 | `7eb67df6c2425b2cd48ce0d7372c23b4e8948af262d7f925bb5da1371abbb008` |

Só a data de expiração dos dois modelos varia. A permissão IAM limita os nomes dos recursos. O conteúdo, versão e quantidade de execuções são controlados pelo operador. Recusar nome ocupado, resposta incerta ou hash AWS diferente do hash pré-fixado. Verificar a política antes e depois da troca, conferir a descrição e os bytes no SSM e ausência de execução anterior. Gravar intenção durável antes de cada chamada com efeitos, sem novas tentativas automáticas. Em dúvida consultar o histórico pelo documento e instância, sem reenviar. Apagar exclusivamente o documento criado e a concessão temporária verificada e conferir a limpeza, inclusive em falha. Não apagar histórico nem artefatos P1.

O [histórico do Run Command](https://docs.aws.amazon.com/systems-manager/latest/userguide/running-commands.html) fica disponível por até 30 dias. Logs do agente e de auditoria podem persistir. O journal local privado terá revisão em 30 dias sem exclusão automática. O inventário não cobre a unidade candidata `posta-owner-ses.service` nem a presença de arquivos de configuração. O Docker pode processar metadados internos completos em memória. Os limites individuais podem somar 187 s e o teto global de 180 s pode encerrar a prova sem inventário. Mesmo nesse caso não repetir. Nenhum valor de ambiente é solicitado como evidência. O pacote não autoriza o corte.

### Proteções adicionais do operador antes da execução

A solicitação acima define os campos operacionais. O executor privado acrescenta apenas um identificador aleatório de correlação em `Comment` (`posta-inspect-` e 32 dígitos hexadecimais) e vincula a criação a um `VersionName` único e independente. Os dois valores são registrados antes de qualquer alteração. O histórico, a resposta do comando e a invocação devem corresponder à tentativa identificada. A limpeza só tenta excluir a versão própria após comparar nome de versão, conteúdo e metadados. Não há fallback de exclusão por nome. A retomada só reconcilia e limpa, valida conta e função sem precisar que a EC2 permaneça online, e nunca concede, publica ou envia de novo.

O journal local conserva uma projeção dos campos permitidos e o hash da saída, em vez de guardar toda a resposta. A saída original permanece sujeita à retenção do SSM. Nos 19 testes simulados passaram a recusa de documento idêntico de outro operador, o bloqueio de um comando alheio após resposta perdida, a retomada com host offline e as interrupções antes da confirmação de cada efeito. A exclusão da versão única não foi testada nesta conta. Se a API recusar, o histórico for inconclusivo ou o acesso expirar antes da limpeza, registrar a pendência e requerer acesso específico se a limpeza precisar de nova concessão. A expiração não exclui a política. O pacote não está liberado para execução automática.
