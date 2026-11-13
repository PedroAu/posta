# Rechecagem independente — ADR-018: autoridade externa

- **Data:** 2026-11-05
- **Resultado:** PASS parcial para o tratamento documental dos cinco achados do [parecer anterior](adr-018-authority-independent-review-20261105.md); **CONCERNS** para especificação executável e NO-GO operacional.
- **Escopo:** análise estática da ADR-018 e de documentação primária da AWS. Não houve provisionamento, consulta à conta, modificação de runtime ou teste de serviços AWS.

## Achados anteriores

1. **Identidade EC2:** a ADR agora esclarece que role da instância é compartilhável, propõe um mediador e exige isolamento efetivo de IMDS/STS, credenciais já emitidas e releases antigas. **Tratado como requisito; não implementado ou demonstrado.** O mecanismo de credenciais por processo e autenticação do mediador continua sem escolha.
2. **Nonce e commits intermediários:** a tabela adicionada exige `PREPARED` externo, reserva local, confirmação externa e só então cifragem, mesmo sem ACK. Também enumera schema, bindings, conflito, replay e checkpoint. **Tratado documentalmente**; a instrumentação não foi auditada aqui nem prova que os commits atuais seguem essa ordem.
3. **Raiz/restore:** o texto agora proíbe bootstrap por ausência e exige âncora administrativa independente de spool e autoridade, reaprovação do recurso restaurado e procedimento para perda da raiz. **Tratado como pré-condição; mecanismo, fonte de continuidade e aplicação ainda são desconhecidos.** A AWS informa que `DescribeTable` retorna um [`TableId` gerado quando a tabela é criada](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_TableDescription.html); esse identificador é um candidato para compor a identidade do recurso, não uma prova isolada contra restauração do item ou substituição da âncora. `DescribeTable` pode ter [visibilidade eventualmente consistente](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/WorkingWithTables.Basics.html): ausência ou divergência deve bloquear, nunca acionar reprovisionamento automático.
4. **Retentativa e limites:** há ID imutável, condição anterior, ledger separado, tratamento de resultado incerto e reconhecimento da janela de dez minutos do token e do limite de item. **Tratado como contrato parcial**, com matriz concreta de estados, serialização, retenção e implementação ainda pendentes.
5. **S3:** delete marker virou teste explícito e são exigidos bloqueio de recriação e recuperação separada. **Tratado documentalmente**; nenhuma política S3 foi criada ou comprovada.

## Achado novo — leitura de dois itens sem fotografia atômica

Na seção **Idempotência e histórico externos**, a ADR determina ler fortemente o item atual e o registro da operação após timeout, 5xx ou falha condicional. **Duas chamadas `GetItem` fortemente consistentes não constituem uma fotografia atômica conjunta.** Uma escrita externa atrasada, ainda em voo após timeout, ou outro ator com permissão pode concluir entre as leituras: a primeira pode observar a versão anterior e a segunda, o registro novo, ou vice-versa. A exclusão local planejada não é, por si, prova de que uma requisição AWS já emitida deixou de executar.

A [AWS recomenda `TransactGetItems` para obter snapshot atômico de itens alterados por uma transação](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/transaction-apis.html). Exigir uma leitura transacional dos itens de estado e operação relevantes, ou um protocolo alternativo que comprove consistência do par e revalide CAS antes de qualquer decisão. Resposta parcial, cancelamento, conflito, timeout ou leitura incompatível mantém `UNCERTAIN`; não converter ausência observada em prova de que uma escrita atrasada não ocorrerá. Testar com resposta perdida e escrita anterior concluindo entre leituras, conflitos e repetição após reinício. A operação de leitura atômica **não** torna DynamoDB e SQLite uma só transação nem cerca o SES.

## Viabilidade e impedimentos para uso real

O DynamoDB regional oferece primitivas candidatas de escrita condicional e leitura/transação que permitem construir parte do protocolo, mas a ADR não constitui prova de que a solução completa seja implementável no host ou segura em produção. Permanecem escolhas e demonstrações obrigatórias:

- **Âncora e credenciais:** meio e proteção da âncora externa, bootstrap autorizado, identidade verificável do recurso e isolamento do mediador frente à role EC2 e credenciais preexistentes.
- **Fencing:** mecanismo efetivo e comprovado que mantenha exclusão durante cada commit SQLite e no início e término da chamada SES; não há prova de que DynamoDB ou o lock local façam isso.
- **Integridade/recuperação:** formato e chave do compromisso, retenção do ledger, preservação/rotação de chaves, reconciliação de requests possivelmente perdidos e procedimento para perda ou restauração da própria autoridade.
- **Modelo de uso:** catálogo/schema, limites de capacidade, disponibilidade, custo, IAM, auditoria, implantação e testes no ambiente AWS autorizado. A alternativa S3 também permanece apenas candidata.

Testes em fixture podem ajudar a especificar transições e falhas sem criar recursos. Eles não provam o comportamento AWS, persistência física, isolamento do host, cobertura de eventos nem autorizam ACK, envio ou saída de manutenção. A aprovação de custo e provisionamento deve ser tratada conforme as autorizações existentes.

## Proveniência

| Arquivo | SHA-256 |
| --- | --- |
| `docs/architecture/decisions/ADR-018-autoridade-externa-frescor.md` | `3bb3450f50a36603f8f5bfc6923b47d71346f91592d5a8fed106ef659ca761c2` |

Nenhum teste de runtime ou AWS foi executado nesta revisão documental.
