# QA independente — bootstrap V2 e perda da guarda do host

- **Data:** 2026-11-05
- **Resultado:** FAIL parcial — a guarda do host pode ser perdida durante um tick e uma segunda chamada ao adaptador ainda ser iniciada antes da detecção.
- **Escopo:** SQLite temporário, Express em loopback, duas mensagens sintéticas, transporte e guardas simulados. Sem rede externa, provedor, dados ou servidor operacional.

## Reprodução

Uma fixture `0004` com campanha aprovada e dois jobs foi aberta com `bootstrapV2Core`. O verificador de host confirmou geração `host-1`; o verificador de envio e o lock de envio permaneceram válidos. O primeiro `send` sintético alterou o estado da guarda do host para inválido e retornou sucesso. A mesma execução de `tick` iniciou o segundo `send`; somente depois da execução do core o bootstrap detectou a perda e rejeitou o tick.

Resultado observado: `queueStatus=200`, `totalSends=2`, `sendsAfterHostLoss=1` e `tick rejected: Bootstrap V2 indisponível.` Os quatro testes existentes de `tests/bootstrap-v2-core.test.mjs` passaram (4/4, exit 0), mas não cobrem perda da guarda de host entre jobs ou durante uma operação HTTP assíncrona.

O teste estabelece falha de composição quando o verificador do host reporta perda enquanto a guarda de envio reporta posse. O verificador é sintético e fornecido por uma composição confiável: o ensaio não prova que o host ou provedor reais admitiriam tal estado, nem demonstra envio externo. `bootstrapV2Core` é interno, não está conectado ao entrypoint e a produção permanece fechada.

## Correção necessária

Vincular a validade e geração da guarda do host ao controle de admissão, à guarda de envio e às verificações nas fronteiras das operações, de modo que uma perda observada impeça a próxima chamada ou commit. Testar perda durante o primeiro envio, entre jobs, durante handler HTTP e nos limites de claim/finalização, inclusive com promises imediatamente resolvidas. Guardas falsas não comprovam exclusão irrevogável durante a janela de commit nem encerram uma chamada externa já iniciada; a implementação operacional continua dependente de fencing efetivo e reconciliação de resultados incertos.

## Hashes SHA-256

| Arquivo | SHA-256 |
| --- | --- |
| `server/bootstrap-v2-core.mjs` | `193898d1a39812b4c3506797ac22badfec35745dc6b73b19f294629ece3a49a2` |
| `server/operation-runtime-v2.mjs` | `2d5be90b6924a5c461d29e16419f68739aa86242a4abba8e2fadd2aac829ad99` |
| `tests/bootstrap-v2-core.test.mjs` | `88ba423cad3aed6fc250f5349bc01f61f555fd0ca67ee71dc106dc4ffb637eb1` |
