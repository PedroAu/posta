# Inventário dos ingressos duráveis — 03/12/2026

Stories 0.2 / 1.1. Recorte @devops somente leitura de produção e testes locais existentes. **Ingresso operacional ainda não integrado; ACK HTTP e DeleteMessage permanecem fechados.** Nenhuma chamada AWS, implantação ou envio.

## Fronteiras observadas

| Fronteira | Implementação existente | Próxima ligação necessária |
|---|---|---|
| Coordenador → spool | `posta-intake-coordinator-context.mjs` carrega FD3 e consome capability; engine expõe somente `status/close`. Validação inicial do journal ocorre sob transação curta, liberada antes do retorno. | Executor produtivo privado para persistir e reconciliar, sem expor DB/chaves ou reutilizar callbacks de teste. |
| Autoridade | Protocolo V2 e dispatcher Python recusam `storeId != main`. Âncora/journal do spool usam identidade própria. | Contrato de autoridade spool e transporte autenticado separados; main não serve como substituto. |
| Escopo supervisor | FD6 vincula contexto/identidade main; allowlist normal auth/consent/schedule-operation, recuperação restrita. | Vincular o novo escopo ao spool e serializar com a barreira/replay sem relaxar escopos main. |
| Descadastro HTTP | Receiver fechado; experimental valida POST manual/one-click e sempre responde 503, inclusive após persistência experimental. GET não aceita intenção. | Reader autenticado do índice de tokens, canal receptor→coordenador e evidência durável/barreira antes de qualquer ACK. |
| SNS | `durable-sns-ingress` exige resultado privado do coordenador e deduplica; não aceita objeto semelhante como comprovante. Rota do receiver é `/webhooks/ses`. | Composição produtiva de validação SNS com tópico/certificado/limites existentes e entrega autenticada ao spool. Coordenador não ganha SDK/rede por conveniência. |
| SQS | Fonte operacional fixa usa IMDS e somente recebimento; consumer preserving recusa ReceiptHandle, persiste via ingresso marcado e conserva mensagem. | Conectar fonte ao executor real; Delete exige contrato/prova própria, não um booleano passado pelo chamador. |
| Recuperação | Existem replay V2, archive/staging/genesis e cold loaders. Factories `private-async-spool` recusam produção explicitamente. | Selecionar composição operacional adequada e provar crash/reopen, cobertura/replay/cutover; não remover guardas de teste. |

A ADR-018 já atribui main/spool ao mesmo coordenador, mas exige identidades, journals e autoridades separados. A implementação de escopo descrita nela é main; o replay futuro deve conservar a autoridade distinta do spool. Não há fundamento para trocar 503 por 2xx apenas conectando o receiver à factory experimental.

## Prova dirigida atual

Comando: `node --test tests/intake-receiver.test.mjs tests/durable-sns-ingress.test.mjs tests/durable-sqs-preserving-consumer.test.mjs tests/operational-preserving-sqs-source.test.mjs`.

Node **v25.8.1/macOS: 31/31 PASS**, sem skips. Log e SHA no JSON adjacente. Inclui HTTP loopback real, parsing estrito, persistência/deduplicação experimental, recusa de comprovante forjado, preservação sem receipt/delete, drift da fonte e recusa de endpoint IMDS substituído. Autoridade/fence/SNS/SQS das fixtures são sintéticos; isso não comprova IAM, assinatura SNS externa, retry/DLQ AWS nem ACK operacional. Não foi executado novo ensaio Linux/systemd neste recorte; havia suíte geral de outro agente ativa e ela não foi duplicada.

## Decisão necessária antes da implementação

Arquiteta acionada para definir reutilização exata do transporte de autoridade por store e do escopo supervisor, além da origem confiável de tokens/SNS. O próximo incremento deve ligar persistência confirmada e recuperação sob essas identidades e provar falhas antes/depois do commit; ACK/cutover requerem as condições da Story 0.2 AC5–9. Nenhum protótipo paralelo ou alteração de produção foi criado neste inventário. As tarefas operacionais permanecem abertas.

Hashes são fotografia dos arquivos no momento do inventário; trabalho paralelo pode alterá-los. Gates gerais serão responsabilidade do incremento que modificar produção; este documento não atribui resultado novo à suíte geral em curso.
