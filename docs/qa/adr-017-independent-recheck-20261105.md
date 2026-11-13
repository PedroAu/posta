# Rechecagem independente — ADR-017 integração de manutenção V2

- **Data:** 2026-11-05
- **Resultado:** PASS parcial quanto ao tratamento documental dos quatro achados do [parecer anterior](adr-017-independent-review-20261105.md). A integração local com guard de envio sempre fechado pode ser preparada conforme o contrato; este parecer não libera operação, migração no banco real ou envio.
- **Escopo:** comparação estática com o código local e ADRs 014/016, sem alteração de runtime ou acesso a serviços operacionais.

## Achados reavaliados

1. **Ordem do guard e `markStarted`:** a ADR agora determina recusa antes de marcar início e, se houver claim prévio com prova de que nenhuma chamada começou, `finish(not_started)` antes de `markStarted`. Uma falha posterior permanece bloqueante pela API atual; a proposta não a converte indevidamente em `not_started`. A sequência corresponde às restrições examinadas em `server/maintenance-v2.mjs`.
2. **Posse do adaptador:** a ADR determina remover a referência `emailProvider` retornada por `createApp`, limitar saídas de diagnóstico e inventariar imports e chamadas, preservando a recusa incondicional enquanto não houver enforcement. A implementação e a ausência efetiva de bypass ainda precisam de revisão dos bytes finais.
3. **Identidade do arquivo no bootstrap:** o contrato agora exige estabilidade e exclusão desde a inspeção até a abertura para escrita e inicialização, incluindo banco/WAL/SHM, e não apresenta `stat` ou `O_NOFOLLOW` como prova suficiente. Na ausência de controle demonstrado no host, a admissão operacional permanece fechada.
4. **Barreira compartilhada:** o documento agora exige participação de descadastro, SNS, supressão e alterações relevantes na mesma exclusão, além de prova da ordem até o ponto efetivo de início do adaptador. Distingue pedido aceito de resultado desconhecido e não usa transação SQLite durante I/O como substituto de fencing.

## Limites da conclusão

Esta revisão aprova somente o tratamento textual dos achados citados como base para preparar a fatia local com envio negado. Fakes e identidades de fixture não comprovam o supervisor, filesystem, autoridade ou credenciais no servidor AWS. O contrato ainda exige implementar e testar bootstrap, migrações, middleware, worker, teste SES, inspeção, exclusão compartilhada e limites de falha; o estado `prepared`/`uncertain` e o recebimento durante manutenção não foram validados operacionalmente aqui. Qualquer mudança no contrato ou código requer revisão sobre os bytes novos.

| Arquivo | SHA-256 |
| --- | --- |
| `docs/architecture/decisions/ADR-017-integracao-manutencao-v2.md` | `95b9f346b0fdd141cbf25d55de4aade49bdc8e9c267601128f8596c7a68ce8a2` |
| `server/maintenance-v2.mjs` | `33de0a13a25a36a246d0620a21d2a3c396d114e5404fefb0e9923dfff96fbedb` |
| `server/app.mjs` | `63e211465f477ab1312b730d184cd6b943fc59446090f687e838649467c9902e` |

Nenhum teste, deploy, consulta de host, migração ou envio foi executado nesta rechecagem.
