# Revisão independente — ADR-018: autoridade externa e fencing

- **Data:** 2026-11-05
- **Resultado:** CONCERNS para implementação operacional; os serviços são candidatos, não escolhas aprovadas. A ADR apresenta corretamente que DynamoDB/S3 não cercam SQLite nem SES, que resultados incertos falham fechados e que não há transação conjunta. A análise abaixo aponta requisitos que precisam ser especificados e demonstrados antes de implementar ou liberar ACK, recuperação ou envio.
- **Escopo:** revisão estática de ADRs 011/012/014/018 e configuração local AWS/Compose, mais documentação oficial AWS. Não houve consulta à conta, alteração de infraestrutura ou teste em servidor real.

## Achados

### HIGH — Identidade da autoridade na EC2 e acesso por processos antigos

A ADR solicita identidade de serviço distinta, IAM mínimo e mediação, mas não define como obtê-los no host histórico com Docker Compose e role de instância. A [AWS explica](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_use_switch-role-ec2.html) que uma EC2 possui uma role de instância e que aplicações que a utilizam compartilham suas permissões. Separar UIDs, processos ou containers não equivale a emitir identidades AWS separadas. Credenciais anteriormente obtidas também podem permanecer utilizáveis: remover permissão local de um caminho não demonstra sua revogação.

**Necessário:** especificar concretamente o mediador e sua identidade, impedir que aplicação/receptor/worker e releases antigas obtenham ou usem credenciais da autoridade fora do mediador, restringir IMDS/STS e demais fontes de credenciais conforme o ambiente real, demonstrar contenção de credenciais/conexões pré-existentes e testar negações para cada identidade. IMDSv2 ou hop limit, isoladamente, não comprovam isolamento de autorização entre processos; indisponibilidade ou dúvida deve manter ACK/envio fechados. A AWS descreve particularidades de [IMDS em containers](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/instancedata-data-retrieval.html). Não se afirma que o host real tenha as permissões ou controles históricos, pois não foi consultado.

### HIGH — Cobertura das reservas de nonce e commits intermediários

O título do protocolo fala em mutações que podem ser confirmadas e remete a proteção de nonce à ADR-011, mas não fixa explicitamente a ordem/atestado para **toda reserva durável de nonce antes da cifragem**, inclusive quando a intenção falha e nunca há ACK. A ADR-011 permite commit independente da reserva antes de cifrar. Se uma reserva/cifragem ocorrer fora do avanço externo e uma cópia antiga do spool for restaurada sob a mesma época, um checkpoint externo só da intenção confirmada pode parecer atual apesar da regressão do contador.

**Necessário:** enumerar schema, abertura pessimista, reserva de nonce, bindings, dedup/conflito/quarentena, intenção, replay e checkpoint; definir para cada commit quem detém a exclusão, qual operação externa o precede, o que confirma continuidade e como tratar crash/resultado incerto. Nenhuma cifragem pode usar uma época cuja continuidade não esteja comprovada; se houver restore/clone ou dúvida, tornar a época antiga somente leitura e exigir material e época comprovadamente novos segundo ADR-011. Testar queda após reserva e antes/depois da cifragem, commit incerto e restauração anterior à reserva, inclusive quando nunca houve ACK. Não presumir que a simples comparação de intenções confirmadas cubra os nonces.

### HIGH — Identidade de raiz e recuperação da autoridade ainda indeterminadas

A ADR reconhece que restaurar/excluir/recriar a autoridade é perigoso, mas não especifica como uma instância distingue uma tabela restaurada, uma tabela recém-criada com a mesma chave lógica ou um estado regressivo de uma primeira instalação legítima. Um item monotônico só demonstra monotonicidade enquanto sua identidade e seu domínio de confiança não forem substituídos. Aceitar ausência como bootstrap por padrão ou permitir que o cliente escolha nome/ARN abre margem para uma raiz antiga parecer nova.

**Necessário:** definir bootstrap com identidade de instalação e recurso vinculada a uma âncora de confiança fora da área de restauração, controle de criação/rotação e aprovação, identificação imutável verificável da autoridade escolhida, recusa de item/tabela/versão ausente em instalação previamente provisionada, IAM/SCP e auditoria aplicáveis e procedimento de desastre com evidência independente. Uma restauração do DynamoDB em uma tabela nova exige reconciliação e reaprovação da identidade, não somente reconfigurar o ARN. A AWS documenta as permissões separadas de [backup/restauração](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/backuprestore_IAM.html). Como administradores podem contornar políticas, definir explicitamente a fronteira confiável e o procedimento de perda dessa raiz.

### MEDIUM — Retentativa externa e janela de idempotência

O contrato exige identificar repetição ambígua, porém ainda não define transições condicionais completas nem retenção do identificador e do resultado por operação para crash, timeout, `ConditionalCheckFailedException` ou 5xx após `PREPARED`/`CONFIRMED`. A AWS alerta que um 500 em escrita de item único pode ter ocorrido ou não e recomenda leitura/condição para desambiguar ([erros DynamoDB](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Programming.Errors.html)). Se for escolhido `TransactWriteItems`, seu `ClientRequestToken` é idempotente apenas por [10 minutos](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_TransactWriteItems.html), insuficiente como registro durável para retentativas após reinício prolongado.

**Necessário:** definir matriz de estado e operações CAS por ID imutável, conteúdo/geração exatos e prova de resultado durável; em repetição posterior à janela, reconsultar estado fortemente consistente, comparar ID, versão e compromisso e reconciliar sem sobrescrever operação concorrente. Nunca presumir que falha condicional ou timeout prova ausência de commit; testar pausas além de 10 minutos logicamente via relógio fake e reabertura real, sem tratar relógio fake como prova AWS. Limitar crescimento de histórico: um item DynamoDB tem máximo de [400 KB](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Constraints.html); selecionar e testar desenho de histórico/retenção sem descartar o mínimo necessário à reconciliação.

### MEDIUM — A alternativa S3 precisa tratar exclusão e marcador de exclusão

A ADR já cita ABA e exclusão, corretamente, mas deve tornar o caso de marcador de exclusão um teste obrigatório: a AWS informa que `If-None-Match: *` pode ter sucesso quando a versão atual é um delete marker, mesmo em bucket versionado ([escritas condicionais S3](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html)). Assim, versionamento + escrita condicional não impede rebootstrap de autoridade. Exigir prova de política de negação de exclusão/recriação e caminho de recuperação; não escolher alternativa somente por haver ETag.

## Parecer e próximos passos

A proposta pode orientar testes locais e detalhamento de arquitetura. **Não está pronta como contrato executável nem seleciona DynamoDB ou S3.** Antes de iniciar integração com ACK/cutover: revisar as quatro fronteiras de confiança acima, criar protocolo versionado e testes de falha por commit, aprovar políticas de segurança/chave/retorno, avaliar custo e provisão e demonstrar fencing no host real em ambiente autorizado. Autoridade indisponível, inconsistência ou recuperação não demonstrada preservam `UNCERTAIN`; nada aqui autoriza gasto, implantação ou envio. Resultados de testes com fakes não comprovam comportamento AWS, durabilidade física ou isolamento do host.

## Proveniência

| Arquivo local | SHA-256 |
| --- | --- |
| `docs/architecture/decisions/ADR-018-autoridade-externa-frescor.md` | `280789c50a1727c28a49ad99d49b50bdde2c9b41fa3237113945b943c9e99fa9` |
| `docs/architecture/decisions/ADR-012-barreira-recuperacao-spool.md` | `3d679817694f78ad4614b9b753b575b793a133f71d22548d108eac578102f495` |
| `infra/aws/posta-host.json` | `d83fc6a2afad8dc2a5db601f990f88d432a832d9738bab59e956b94dbbcfddbf` |
| `infra/aws/compose.yaml` | `9c471ddf1e0ec81151d780a2c962994bf6328c30aab0d4e6ffef1c77d4aa3a65` |
