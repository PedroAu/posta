# ADR-020 — Continuidade independente da testemunha de chaves do spool

**Estado:** candidata para revisão PO/QA e decisão do usuário sobre custódia/conta; não aprovada para implantação ou contratação.

**Data:** 2026-12-03. **Autores:** @architect / @data-engineer. **Base examinada:** `4062720`.

**Stories:** [1.1](../../stories/1.1.story.md), pendências de consumo CAS e restore conjunto; [0.2](../../stories/0.2.story.md), AC 5, 6, 8, 9 e 10. Complementa a [ADR-018](ADR-018-autoridade-externa-frescor.md) e a [nota de continuidade](../nota-continuidade-testemunha-projecao-revisoes.md), sem substituir os gates de envio ou o protocolo de remoção da barreira.

## Problema comprovado e limite da decisão

O candidato Cloudflare separa cerimônia e runtime, mas o consumo de bootstrap e o checkpoint continuam no domínio restaurável do Durable Object (DO). `independentFloorSha256` em `infra/cloudflare/spool-key-witness/src/runtime.mjs` só recebe validação de formato. Restaurar conjuntamente o DO e a autoridade DynamoDB permite apresentar um passado coerente e assinado. Um desafio novo prova resposta recente de quem possui a chave; não prova atualidade do estado restaurado.

A [revisão existente](../revisao-spool-key-witness-do-20261203.md) também identifica identidade de encarnação insuficiente, auditor operacional ausente e reconciliação limitada pela expiração do envelope. A observação histórica R1 dessa revisão foi corrigida documentalmente: o comentário do entrypoint já declara que os controles independentes não estão implementados. Esta ADR não apresenta a correção do comentário como correção do protocolo.

Hipótese de confiança: a nova autoridade e sua custódia permanecem íntegras quando administradores dos dois domínios anteriores restauram, apagam ou substituem seus estados. Não há garantia contra um ator capaz de restaurar também essa autoridade, substituir a raiz de confiança dos consumidores e reconfigurar todos os domínios. Uma cadeia infinita de testemunhas não resolve esse problema.

## Evidência disponível sobre contas e recursos

O [inventário AWS registrado](../../qa/aws-inventory-current-20261203.md), coletado em 03/12/2026, identifica a conta `620444453976`, região `us-east-2`, e tabela de autoridade ativa com cobrança sob demanda, proteção contra exclusão e PITR. Metadados e backup não comprovam continuidade lógica. O [pacote SSM](../../qa/ssm-inspection-approval-package-20261203.md) registra que `rhcursos-email-deployer` pode executar `iam:PutRolePolicy` no conjunto `rhcursos-email-*`, que abrange a própria role; houve uso autorizado dessa capacidade. Isso não é uma auditoria de todos os privilégios, mas impede tratar apenas uma nova política/tabela nessa conta como custódia independente.

Os arquivos `infra/cloudflare/spool-key-witness/wrangler*.jsonc` e seu README são candidatos; não comprovam conta implantada, endpoint, Access ou custódia. Nos artefatos examinados não foi comprovada uma segunda conta independente AWS, Cloudflare ou GCP. Não houve consulta a contas externas nesta decisão. A existência de recursos em outros domínios permanece desconhecida.

## Opções e decisão candidata

| Opção | CAS e leitura | Risco de restauração/administração | Decisão |
| --- | --- | --- | --- |
| DynamoDB, uma região, em conta AWS com custódia independente | Transação condicional e leitura forte da tabela; reusa padrões do projeto | Dono da conta, gestão Organizations/SSO, código, chaves e recuperação precisam ficar fora dos poderes dos domínios anteriores | **Preferida condicionalmente**, pela proximidade com o contrato existente e custo ocioso baixo |
| DO SQLite em outra conta Cloudflare independente | Armazenamento transacional e fortemente consistente | PITR, exclusão e troca de código continuam disponíveis a administradores; outro token na mesma conta não separa custódia | Alternativa viável sob a mesma hipótese de confiança, sem conta comprovada |
| Firestore em projeto/conta administrativamente independente | Transações atômicas e leituras fortes | Introduz nova identidade, SDK e operação; não elimina confiança no administrador do projeto | Alternativa se a custódia independente já existir; não contratar por esta ADR |
| Outra tabela na conta atual ou outro DO na mesma custódia | Pode fornecer CAS tecnicamente correto | Continua restaurável/reconfigurável pelo mesmo domínio | Não satisfaz independência |
| S3 Object Lock como autoridade única | Retenção imutável por versão e escritas condicionais | Novas versões e delete markers continuam possíveis; retenção não seleciona sozinha a cabeça atual | Útil como arquivo de evidência; insuficiente isoladamente para este protocolo |

As propriedades transacionais e o limite de dez minutos do token DynamoDB estão na [documentação de transações](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/transaction-apis.html). As [leituras fortes](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/HowItWorks.ReadConsistency.html) devem usar a tabela, não GSI/stream. Replicação, PITR e global tables não substituem separação administrativa; esta proposta evita uma decisão adicional sobre replicação multirregional.

As propriedades e os poderes de recuperação do DO constam da [API SQLite](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/). As [roles de Workers](https://developers.cloudflare.com/workers/authorization/workers/) permitem limitar operadores, mas o [Super Administrator](https://developers.cloudflare.com/fundamentals/manage-members/roles/) mantém poderes amplos. Firestore documenta [transações](https://docs.cloud.google.com/firestore/native/docs/manage-data/transactions) e [leitura forte](https://docs.cloud.google.com/firestore/native/docs/understand-reads-writes-scale). No S3, [Object Lock](https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lock.html) protege versões; [condicionais](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html) operam sobre a versão corrente. Essas fontes fundamentam a comparação; nenhuma comprova contratação ou configuração do Posta.

**Escolha proposta:** serviço pequeno na conta independente, composto por HTTP API, Lambda, DynamoDB sob demanda e chave de assinatura sob sua custódia. O cliente principal não recebe acesso direto de escrita à tabela nem à chave. Não criar recursos até o usuário decidir a conta/custódia e PO/QA revisarem protocolo e poderes efetivos. Se a independência não puder ser comprovada, manter o candidato fechado; não substituir silenciosamente por uma segunda tabela na conta atual.

## Estado e protocolo mínimos

O contrato canônico versionado terá um `authorityDomainId` e uma cabeça contendo: revisão monotônica; fase; checkpoint de origem `{version,digest}`; digest do histórico; identificação do deployment/configuração/geração; encarnações verificadas da tabela e do DO; chaves permitidas e revogadas; tentativa pendente. Cada tentativa imutável vincula `attemptId`, `operationDigest`, finalidade, cabeça anterior, alvo, principal e consumo de autorização. Não armazenar destinatários, conteúdo de campanha ou material secreto de chaves.

| Estado | Admissão | Transições permitidas |
| --- | --- | --- |
| `UNPROVISIONED` | Fechada | Consumo único de autorização administrativa para `PENDING_BOOTSTRAP` |
| `PENDING_BOOTSTRAP` | Fechada | Reconciliação da mesma tentativa; confirmação exata para `CURRENT` |
| `CURRENT` | Condicionada à operação e ao fence existentes | Reserva CAS para `PENDING_ADVANCE`; transição administrativa de revogação/retirada |
| `PENDING_ADVANCE` | Novas operações fechadas | Reconciliação da mesma tentativa; confirmação exata do alvo para `CURRENT` |
| `REVOKED` / `RETIRED` | Fechada | Consulta histórica; eventual sucessor explícito, preservando consumo e histórico anteriores |

`UNKNOWN` é o resultado da observação sem prova suficiente, não uma justificativa para gravar uma cabeça conveniente. Continua fechado. Erros ou timeouts não apagam pendências.

1. **Reservar antes de modificar.** Fazer `TransactWriteItems` com Update condicional da cabeça esperada e Put da tentativa sob `attribute_not_exists`. O Update contém a condição da própria cabeça; não adicionar ConditionCheck separado para o mesmo item. Registrar consumo antes de provisionar o DO ou alterar a autoridade de origem. Usar o ledger durável para idempotência além dos dez minutos do token do SDK.
2. **Executar somente a tentativa reservada.** O protocolo vincula os comandos existentes ao digest reservado. Concorrência divergente perde o CAS. Resultado de rede desconhecido obriga consultar/reconciliar o mesmo `attemptId`; não emitir novo nonce para contornar incerteza.
3. **Confirmar evidência completa.** O auditor de origem verifica identidade efetiva, tabela física, operação/índices/histórico e leituras consistentes dentro do escopo exigido. Verifica também checkpoint e recibo exatos do DO. Uma segunda transação independente conclui a tentativa e avança a cabeça. Não há transação distribuída automática entre provedores: a fase pendente cobre as janelas de crash e impede nova admissão.
4. **Nunca recriar por ausência.** Após consumo, encontrar storage vazio não autoriza novo provision. Um crash entre consumo e provision pode exigir recuperação administrativa. Exclusão/PITR/substituição usa sucessor explícito, com encarnação anterior retirada; não libera consumo nem unicidade de material já reservado. Cancelamento não autoriza reciclar chaves ou tratar origem incerta como não executada.
5. **Consultar continuidade online.** Cada consumidor frio e cada operação que possa emitir/aceitar material gravável devem obter resposta autenticada da autoridade independente, vinculada a desafio novo, prazo monotônico local, revisão, checkpoint, encarnações e revogação. A resposta requer leitura forte; replay, timeout, assinatura desconhecida ou divergência fecham o caminho.
6. **Não transformar leitura em exclusão.** Uma leitura forte não impede a próxima escrita. A autorização da operação precisa ser serializada pelo CAS da tentativa e pelo fence existente; rotação/retirada não pode atravessar uma tentativa em voo sem reconciliação e contenção. Não aceitar uma resposta fresca como lease ilimitado. A composição exata entre escopo local e tentativa independente é um gate de implementação e revisão, não um efeito atribuído ao HTTPS.
7. **Separar consulta de reexecução.** Uma consulta autenticada de status pode reconhecer tentativa antiga após expiração do comando original. Não renova a autorização da mutação nem expõe nova capability de bootstrap. Ela distingue recibo histórico de checkpoint atual.

A identidade física deve ser observada por administração confiável e pinada, incluindo conta/região/TableId/criação e namespace/objeto/encarnação do DO. [DescribeTable](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_DescribeTable.html) fornece metadados úteis; um UUID enviado pelo chamador ou nome lógico estável não prova criação física. O procedimento de custódia precisa impedir a troca desses pins pelo administrador contra quem se pretende proteção.

## Credenciais, recuperação e independência

- Separar principal de consulta, principal de comandos e custódia de bootstrap/rotação. Clientes de origem só podem solicitar operações que o serviço valida; não recebem `UpdateItem`, `RestoreTable*`, publicação de código ou `kms:Sign` diretos. Evitar segredo permanente compartilhado; selecionar autenticação de workload assinada e pinada no desenho de implantação.
- A role do serviço recebe somente operações necessárias na tabela/chave exatas. Cerimônia usa identidade temporária, autorização explícita e retirada posterior. Revogação e troca de chave são transições versionadas; um cache de chave pública não autoriza repin unilateral.
- A conta independente não pode ser administrada por credenciais, recovery email, SSO, pipeline ou raiz Organizations controlados pelo domínio anterior. Uma conta membro com SCP é defesa útil, mas [SCP não restringe a management account](https://docs.aws.amazon.com/organizations/latest/userguide/orgs_manage_policies_scps.html); a custódia dessa gestão é parte da prova.
- O ledger independente não pode voltar a um backup antigo preservando a mesma identidade de autoridade. [PITR DynamoDB restaura em nova tabela](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Point-in-time-recovery.html); o serviço deve recusar repin automático. Desastre desse ledger interrompe operação até recuperação que prove o último estado ou sucessão administrativa conservadora. Backup aumenta disponibilidade; não é prova de que nada ocorreu depois dele.
- Assinatura: preferir Ed25519 para compatibilidade com os verificadores atuais, somente após vetores de interoperabilidade e disponibilidade regional. A [documentação KMS](https://docs.aws.amazon.com/kms/latest/developerguide/supported-algorithms.html) lista Ed25519; fixar variante e codificação, sem confundir mensagem RAW com variante prehash. A escolha de assinatura/custódia não está implementada por esta ADR.

## Custo e risco operacional

Não há orçamento aprovado. Dimensionar consultas, transições, tamanho de itens, assinatura, logs e retenção antes de contratar. São valores públicos consultados em 03/12/2026, em USD, sem impostos, não cotação da região Ohio.

- Como referência **us-east-1**, o [preço DynamoDB sob demanda](https://aws.amazon.com/dynamodb/pricing/) usa US$ 0,625/milhão de unidades de escrita e US$ 0,125/milhão de leitura. Uma transição com duas fases, cada uma alterando dois itens de até 1 KB transacionalmente, consome oito unidades de escrita: 100 mil transições dão US$ 0,50. Um milhão de leituras fortes individuais até 4 KB dá US$ 0,125. Itens adicionais, TransactGet, armazenamento, backup e falhas condicionais exigem dimensionamento próprio.
- [HTTP API](https://aws.amazon.com/api-gateway/pricing/) tem exemplo de US$ 1/milhão; [Lambda](https://aws.amazon.com/lambda/pricing/) acrescenta requisições e duração. Não assumir franquia gratuita ou tráfego sem custo.
- [KMS](https://aws.amazon.com/kms/pricing/) inclui US$ 1/mês por chave gerenciada pelo cliente. Como sensibilidade, o exemplo oficial de assinatura ECC de 256 bits custa US$ 0,15/10 mil solicitações: um milhão daria US$ 15, além da chave. Esse exemplo **não é cotação Ed25519**; validar SKU/região antes de escolher. Assinaturas assimétricas não usam a franquia de operações simétricas. A frequência de comprovação pode dominar o custo; não se assume uma chamada por e-mail.
- [Workers Paid](https://developers.cloudflare.com/workers/platform/pricing/) tem assinatura mínima de US$ 5/mês, com [cobrança DO](https://developers.cloudflare.com/durable-objects/platform/pricing/) por requisição, duração e armazenamento/operações SQL. Limites gratuitos podem interromper serviço; não são justificativa de disponibilidade. [Firestore](https://cloud.google.com/firestore/pricing) varia por localização e operações; orçamento dependeria da conta ainda não escolhida.

Riscos principais: maior dependência de rede e disponibilidade; contenção por cabeça global; assinaturas frequentes; dependência do custodiante independente; operação presa após resposta perdida; perda de capacidade operacional após desastre da autoridade. Medir escala e latência antes de particionar: introduzir múltiplas cabeças sem preservar unicidade global pode reabrir o problema.

## Entregas propostas e provas de aceite

Implementar somente depois da revisão, em recortes rastreados às stories:

1. **Contrato puro local — Story 1.1.** Novos `server/intake/spool-key-continuity-contract.mjs` e `spool-key-continuity-engine.mjs`, com schema exato, máquina de estados, builder transacional e reconciliação determinística. Reusar os contratos de `operational-spool-key-reservation.mjs` e `operational-spool-key-reconciliation.mjs`; não duplicar a autoridade de origem.
2. **Integração candidata — Stories 1.1/0.2.** Novo `operational-spool-key-continuity.mjs`; alterar os pontos necessários de `spool-key-witness-admin-contract.mjs`, `spool-key-witness-store.mjs`, `operational-spool-key-witness.mjs` e `infra/cloudflare/spool-key-witness/src/runtime.mjs`. Bootstrap exige consumo independente; runtime exige continuidade atual; reconciliação permite status expirado sem novo comando. Todo artefato candidato conserva `authorityCurrent`, `materialUnique`, `admission`, `ack` e `send` falsos até promoção específica comprovada.
3. **Provas locais adversariais.** Testes novos de contrato/engine e ampliação de `tests/spool-key-witness-workerd.test.mjs`: duas reservas concorrentes; tentativa divergente; resposta perdida antes/depois de cada commit; consulta depois de expiração; ledger/DO/origem parcialmente avançados; exclusão e recriação; PITR DO e restore simultâneo DO+Dynamo antigo; revogação; troca de encarnação; cold start sem cache; resposta assinada antiga com novo transporte; reordenação; serviço indisponível; material reservado em tentativa abortada; restauração do próprio ledger detectada pelo pin ou tratada como falha da hipótese de confiança. Um clone com mesmos bytes não será chamado de detectável se a identidade/custódia não o distinguir.
4. **Composição com fence — Story 1.1.** Provar interleavings entre concessão, avanço, retirada e operação local; nenhuma operação nova atravessa `PENDING_*`, nenhuma consulta isolada autoriza mutação após retirada. Interromper processos reais no ensaio local, preservando diretórios e ledger, e reconciliar somente a tentativa original. Modelos em memória não bastam para durabilidade entre processos.
5. **Barreira e recuperação — Story 0.2.** Após continuidade confirmada, ainda exigir origem autenticada, cobertura completa de replay, identidade exata da barreira e exclusão comprovada antes de removê-la. Testar crash entre commit main e marca `applied` do spool sem duplicar efeito. Esta ADR não fornece SourceCut/ReplayCoverage nem autoriza limpar barreira.
6. **Prova operacional separada.** Inventário atual de identidades e poderes de restauração/repin em todos os domínios; conta/custódia selecionadas; autorização do usuário para recursos/custos; revisão IAM/raiz/pipelines; criação e políticas com hashes aprovados; testes negativos de poderes cruzados; auditor real; ensaio de resposta perdida e restauração em recursos descartáveis autorizados; orçamento/alarme e runbook de revogação/desastre. Nenhuma operação destrutiva em recurso existente é implicitamente autorizada. Atualizar checklist/File List das stories quando os respectivos recortes forem implementados e validados.

## Revisão e resultado desta proposta

- [ ] PO: confirmar rastreabilidade, recortes e que a escolha/contratação da conta continua decisão do usuário.
- [ ] QA: revisar interleavings, cobertura de restore conjunto, limites de custódia e separação entre teste local e promoção operacional.
- [ ] Usuário: decidir conta/custodiante, responsabilidades de recuperação e orçamento após receber alternativa concreta revisada.

Foi produzido somente este documento em worktree isolada. Não houve implementação, modificação de stories, consulta AWS autenticada, implantação, contratação, liberação de recepção ou envio. A revisão documental usa fontes públicas primárias e evidências locais datadas; não certifica o estado atual de contas externas.
