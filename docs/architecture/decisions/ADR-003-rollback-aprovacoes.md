# ADR-003 — Rollback de aplicação e preservação de aprovações

- **Data:** 2026-11-03
- **Estado:** proposta arquitetural para reconciliação da Story 1.1 pelo PO; não aprova a story nem uma operação real
- **Escopo:** schema `0002`, histórico de revisões/aprovações e retorno da aplicação à release anterior
- **Fontes:** [Story 1.1](../../stories/1.1.story.md), [gate arquitetural](../../qa/story-1.1-architecture-regate2-20261103.md), [arquitetura §10](../posta-core-parity-architecture.md#10-estratégia-de-compatibilidade-e-rollback), [PRD CR-008](../../product/posta-core-parity-prd.md#9-requisitos-de-compatibilidade), [contrato de migrações](../../migracoes.md).

## Problema comprovado

`0002` acrescenta revisões, aprovações, vínculos de jobs e triggers. O `down` atual recusa se houver revisões ou aprovações; quando vazias, remove os objetos. Após `down`, o runner remove a entrada `0002` e exige o validador estrito de `0001`, que rejeita tabelas e triggers adicionais. Manter as tabelas de histórico no mesmo banco e afirmar que a versão física é `0001` contradiz esse contrato. A recusa preserva dados, mas **não demonstra** o rollback com histórico somente leitura exigido pela Story 1.1.

## Decisão proposta

Separar **rollback da aplicação** de **downgrade físico do schema**. Quando existir qualquer histórico ou vínculo de `0002`, conservar o banco em `0002`, com seu ledger/checksum, dados e proteções; não apagar tabelas e não reclassificar o schema como `0001`. O `down` físico deve recusar integralmente e recomendar recuperação/roll-forward. O estado atual faz a recusa dentro da transação depois do backup; antecipá-la antes do backup é melhoria possível, não uma condição já comprovada.

O caminho de rollback exigido pela story deve ser um **rollback funcional da aplicação**, condicionado a todos os seguintes controles verificáveis, que ainda precisam ser implementados ou demonstrados:

1. Interromper scheduler, worker e ingresso de escrita; fechar ambos os gates de envio e garantir bloqueio externo de transmissão. Esperar e reconciliar chamadas já iniciadas; não presumir que uma chamada em voo possa ser cancelada.
2. Produzir backup consistente verificado do `0002` com manifesto e ensaiar restauração em cópia. Cumprir o limite já documentado de impedir renomeação/substituição concorrente do arquivo e de seus diretórios. Nunca trocar checksum de migration aplicada silenciosamente.
3. Provar em fixture representativa que o binário anterior escolhido inicia e lê suas campanhas/drafts, contatos, jobs, supressões e estados em schema `0002`, sem apagar, alterar ou inicializar indevidamente os objetos de `0002`. Se não passar, **não iniciar esse binário contra o banco**; usar correção forward ou restauração em ambiente isolado. Uma alegação de compatibilidade não é prova.
4. Disponibilizar uma via de leitura do histórico `0002` por API/CLI atual ou leitor de auditoria separado que abra SQLite em modo somente leitura, verifique schema/checksum, autentique o operador e derive tenant de identidade confiável. O binário antigo não deve receber uma capacidade de envio por causa dessa leitura. O leitor deve proteger conteúdo e destinatários contra logs, acesso cruzado e cache indevido; histórico e vínculos continuam inacessíveis para escrita.
5. Manter o processo antigo em modo de manutenção sem rotas mutáveis e sem worker. Uma flag implementada apenas no novo binário não protege o binário antigo. Habilitar qualquer operação mutável da release anterior exige avaliação própria de compatibilidade e controle efetivo; não é parte desta decisão.
6. Executar uma prova em fixture com revisões e aprovações, jobs novos e legados, supressões e fila: antes/depois, comparar registros e hashes, ledger/checksum e integridade; consultar histórico pelo leitor; tentar inserir/editar/excluir via leitor e confirmar recusa; reiniciar e repetir. A recusa do `down` físico deve deixar schema/ledger/dados idênticos. Testar falhas e concorrência, além de verificar que nenhuma transmissão ocorreu.

A transição entre releases requer mecanismo operacional de exclusão e reversão de configuração verificável. Não há transação única entre deploy, arquivos e processos: se qualquer etapa falhar, manter manutenção e gates fechados, preservar banco `0002`/backup e reportar estado; só anunciar rollback funcional concluído após a validação de leitura e compatibilidade. Não se deve alegar atomicidade entre filesystem, banco e processos.

## Caminho sem histórico

Em banco de teste sem linhas em todas as tabelas de `0002`, incluindo vínculos de jobs, o `down` físico pode remover objetos `0002`, retirar a versão do ledger e validar `0001`, tudo na transação existente. Pré-validação de todos os passos e backup são obrigatórios. A condição de vazio e as invariantes de integridade devem ser explicitamente testadas; histórico ou vínculo impede esse caminho. O `0001` permanece irreversível.

## Alternativas analisadas

- **Retornar a `0001` com tabelas extras no mesmo banco:** incompatível com o validador e com a identidade do ledger; rejeitada.
- **Excluir histórico ou confiar apenas no backup pré-migração:** o backup anterior à migração não contém aprovações criadas depois; não preserva histórico consultável e é rejeitado.
- **Exportar histórico e depois executar `down`:** demanda protocolo de duas fases, durabilidade, autenticação, leitura, integridade e recuperação entre arquivos, sem atomicidade SQLite entre sistemas de arquivos. Poderá ser estudado em story própria; não é substituto demonstrado para o requisito atual.
- **Afrouxar `0001` ou mudar seus bytes/checksum:** muda um contrato já revisado e pode validar schema divergente. Rejeitada como atalho; qualquer evolução do runner e da política de versões deve ter decisão e migração próprias.

## Consequências e handoff

Esta ADR **propõe uma alternativa** à frase atual da Story 1.1; não altera critérios nem equivale a uma aprovação do PO. O @po/@sm deve reconciliar explicitamente a story com o rollback funcional ou manter o gate `FAIL` até outra estratégia cumprir literalmente o contrato. A implementação deve descrever limites de `0002.down` e demonstrar os controles acima antes de se declarar pronta. A decisão não autoriza alterar o banco operacional, fazer deploy, habilitar envio ou gastar recursos.

O desenho do leitor de auditoria e dos mecanismos de suspensão de worker, autorização e retenção precisa ser detalhado por story/implementação. Esta proposta não afirma que esses mecanismos já existam ou estejam testados. O QA deve distinguir: `down` vazio aprovado, recusa sem perda com histórico, rollback funcional comprovado, restauração em cópia e operação real.
