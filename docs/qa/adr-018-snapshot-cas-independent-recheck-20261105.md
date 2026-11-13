# Rechecagem independente — ADR-018: snapshot e escritas atrasadas

- **Data:** 2026-11-05
- **Resultado:** PASS parcial para o tratamento documental do achado de leituras separadas. A especificação continua **proposta/CONCERNS**, sem comprovação operacional.
- **Escopo:** revisão estática da ADR-018 contra o [parecer anterior](adr-018-authority-independent-recheck-20261105.md) e documentação oficial da AWS. Nenhuma chamada à conta AWS, alteração de infraestrutura ou teste de runtime foi feita.

## Resultado da rechecagem

A ADR passou a exigir fotografia conjunta do estado e dos registros relevantes por `TransactGetItems` ou protocolo equivalente comprovado. Ela diferencia a fotografia da manutenção do lock, reconhece que uma escrita cujo resultado expirou pode terminar **depois** da leitura e proíbe inferir que ausência no snapshot significa ausência definitiva de commit.

O candidato de contenção faz as escritas antigas e a resolução concorrerem pela mesma condição de versão/geração: se a escrita antiga vencer, a contenção falha e o estado é relido; se a contenção vencer, a recusa de todas as escritas antigas precisa ser comprovada. Timeout, resultado ambíguo ou incapacidade de impor a condição mantém `UNCERTAIN`, sem ACK, cutover ou operação conflitante. Esses requisitos tratam o cenário específico apontado; a condição ainda **não foi implementada nem verificada em AWS** e a ADR preserva a necessidade de exclusão efetiva no host para SQLite e SES.

## Detalhes obrigatórios para a futura implementação

- `TransactGetItems` suporta até **100 itens, 4 MB e uma conta/região**, sem consultar índices. Se os registros relevantes excederem isso, não dividir a leitura em páginas e chamá-las de um único snapshot: limitar o conjunto por prova, ou projetar um protocolo alternativo com versão e validação cuja consistência seja demonstrada. Fonte: [API TransactGetItems](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_TransactGetItems.html).
- `TransactWriteItems` também limita itens e tamanho e **não admite duas ações sobre o mesmo item**. Uma condição sobre o estado que também será atualizado deve estar na própria ação `Update`, e não em um `ConditionCheck` separado do mesmo item. A transação deve condicionar o item de estado e a ausência/identidade do ledger de forma coerente, mantendo as chaves de item distintas. Fonte: [API TransactWriteItems](https://docs.aws.amazon.com/amazondynamodb/latest/APIReference/API_TransactWriteItems.html).
- Os itens de estado e ledger devem ser gravados conjuntamente quando o protocolo depender de ambos; leitura conjunta não conserta uma escrita anterior não atômica. Para restauração, a AWS observa que um backup/exportação capturado durante a propagação pode conter apenas parte das alterações de uma transação recente; uma autoridade restaurada não pode ser tratada automaticamente como continuidade íntegra. Fonte: [isolamento e propagação das transações](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/transaction-apis.html). O contrato de raiz da ADR já exige reconciliação e reaprovação; a implementação e os ensaios precisam verificar esse caso.
- `ConditionalCheckFailedException`, cancelamento, timeout e conflito devem permanecer distinguíveis internamente sem expor payload, e nunca provar por si ausência de escrita anterior. Um snapshot não impede uma escrita posterior: CAS/tombstone e credenciais antigas precisam ser realmente governados pelo mesmo protocolo.

## Limites que permanecem

Continuam sem escolha ou comprovação: serviço/mediador e identidade IAM por processo, âncora externa e recuperação da própria autoridade, mecanismo de fencing durante commits e no ponto efetivo de envio, formato e chave do compromisso, cobertura/retensão do ledger, custo e validação na AWS. Testes locais com doubles não provam isolamento, durabilidade física, comportamento de rede AWS ou cobertura de pedidos perdidos. A rechecagem documental **não autoriza** recursos, gasto, envio, ACK ou saída de manutenção.

## Proveniência

| Arquivo | SHA-256 |
| --- | --- |
| `docs/architecture/decisions/ADR-018-autoridade-externa-frescor.md` | `f214ebbe1a557398b4bb9cdabd352bf5370d939c00bd7261e2a8daab9a25ae44` |
