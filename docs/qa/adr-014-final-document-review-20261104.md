# ADR-014 — revisão final das duas pendências documentais

**Data:** 2026-11-04  
**Resultado:** PASS para o tratamento documental dos dois achados do [regate anterior](adr-014-independent-regate-20261104.md), com CONCERNS operacionais já expressos na ADR. Não é gate de implantação ou aceitação das Stories 0.2 e 1.1.

1. **Erro e durabilidade:** a declaração anterior foi substituída pela regra de que erro ou desconexão não comprovam aceitação nem ausência de persistência. A ADR determina reconciliação por identidade idempotente quando o resultado do commit for desconhecido, e condiciona sucesso a commit confirmado e barreira válida. Isso elimina a contradição documental identificada; o comportamento ainda deve ser implementado e testado nas fronteiras de commit e resposta.
2. **Admissão e chamada ao provedor:** o texto identifica explicitamente o cenário do worker suspenso, recusa aprovar chamada direta sem enforcement demonstrado e condiciona a operação à prova no ponto de início, inclusive com processos e credenciais antigas. Apresenta alternativas condicionais e exige testes com perda do coordenador, suspensão/retomada, mudança de geração e chamada em voo. A centralização de adaptador é apenas candidata, sem alegação de solução comprovada. O desenho concreto e sua efetividade continuam pendentes.

O parecer cobre somente esses dois itens nos arquivos lidos. Não certifica IPC, autoridade de frescor, exclusão durante commit, integridade física do host, recuperação de eventos, cobertura ou operação em produção. Sem os mecanismos e evidências específicos, permanecem fechados o ACK operacional e o envio; o estado das stories não foi alterado.

## Proveniência

| Arquivo | SHA-256 |
| --- | --- |
| ADR-014 | `1c30fc90e46ab54846a01f60a2700e5f1f3ec8724a53f3970df701dbc7c31c34` |
| ADR-013, referência | `1d986a6aa21f53935f2af5cc761976a0cdc02c59aff1c5e46bdf337a01ee35fb` |
