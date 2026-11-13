# ADR-010 — Implementação incremental do ingresso durável

**Data:** 2026-11-04  
**Status:** proposta técnica para revisão PO e dados/segurança; não habilita receptor nem envios  
**Fontes:** [Story 0.2](../../stories/0.2.story.md), [ADR-008](ADR-008-eventos-em-manutencao.md), [ADR-009](ADR-009-ingresso-duravel-local.md), [contrato de dados](../maintenance-spool-data-contract.md), [Story 0.3](../../stories/0.3.story.md), [Story 0.4](../../stories/0.4.story.md).

## Decisão proposta

Separar **construção local de componentes reais**, **integração entre processos** e **habilitação operacional**. Ausência de valor ou evidência operacional não impede necessariamente escrever código que os exija, mas deve impedir recebimento/ACK de produção, cutover e retomada. A conclusão sintética da 0.3 não transforma seu helper em componente de produção; 0.4 ainda está em desenvolvimento.

### Contrato fail-closed de configuração

O componente real, inicialmente sem rota pública nem chamadas externas, recebe um objeto de configuração explícito, validado antes de abrir armazenamento. Deve recusar inicialização de modo ativo se faltar: identidade de instalação e tenant, diretório exclusivo privado, provedor de chave identificada e recuperável, proteção de payload/recipient_ref, limites positivos de corpo e espaço, política versionada de retenção e reinscrição e identificador da geração de índice. Não registrar valores secretos ou payloads em erros, logs ou métricas. Não adotar automaticamente memória, chave padrão, retenção infinita ou armazenamento em texto claro como fallback operacional. Testes podem injetar chaves efêmeras e valores arbitrários **apenas em fixtures**.

O objeto validado representa configuração declarada, não prova de acesso, recuperação de chave, volume livre, RPO/RTO ou conformidade de política. O preflight deve verificar, sem revelar segredos, acesso efetivo, integridade, geração, capacidade declarada versus medida e mecanismo de lock em seu ambiente; qualquer ausência ou resultado incerto impede ativação. RPO/RTO, retenção, validade de links após reinscrição, proteção/recuperação de chaves e atendimento a pedidos não aceitos continuam decisões do proprietário e responsáveis de privacidade/operação antes do gate de uso.

### Menor fatia real implementável sem a 1.1 concluída

Uma story de implementação de biblioteca privada para **armazenamento local e replay**, sem servidor, sem ACK HTTP e sem conexão ao worker, pode começar após aprovação de contrato e story, sem exigir `1.1 Done`. Sua API aceita somente dependências de armazenamento, relógio, configuração e chave explicitamente injetadas; a interface de produção não recebe banco operacional implicitamente. Deve construir spool em SQLite privado, validar instalação/geração, registrar intenção autenticada normalizada e sua identidade, diferenciar duplicata e conflito, efetuar commit antes de retornar `persisted`, e reaplicar em banco principal de fixture por marcador idempotente dentro da transação principal. A confirmação interna `persisted` **não é um 2xx HTTP** e não prova que um lock entre processos ou uma barreira de envio existem.

ACs mínimos dessa fatia: testes de persistência após reinício; falhas antes/depois do commit do spool e do marcador principal; duplicatas e conflito; geração/instalação/tenant errados; volume cheio, busy e corrupção quando reproduzíveis ou explicitamente simulados; ausência de segredo no log; permissões; replay e quarentena sem reativar consentimento; nenhum acesso a dados reais ou adaptador de provedor. Referências históricas de destinatário exigem contrato de identidade e reinscrição do [contrato de dados](../maintenance-spool-data-contract.md); na ausência de política, o replay deve manter intenção em quarentena e não escolher um contato atual por email.

Essa fatia requer story própria de implementação e validação AIOX antes de código; não promove a 0.2 nem transforma um teste de biblioteca em serviço operacional. Uma alternativa é decompor a própria 0.2 com critérios explícitos equivalentes, preservando todos os seus ACs de saída e dependências de integração. O PO decide a forma de rastreamento, não uma mudança de escopo de produto.

### Integração e cutover

Depois, integrar o receptor independente aos validadores existentes de SNS e one-click, garantindo validação completa antes do registro e resposta `2xx` apenas após commit e **barreira de transmissão compartilhada comprovada**. GET não efetua descadastro; POST aceito só declara recebimento pendente. Erro/ausência de índice, chave, capacidade, armazenamento, barreira ou configuração retorna falha sem reconhecer intenção. Não se presume retry do cliente de email ou DLQ SNS.

A implementação de receptor e a integração local podem ser desenvolvidas paralelamente à 1.1 somente contra contratos versionados e fakes; o gate final da 0.2 e qualquer ativação dependem de contenção/reconciliação estabilizadas, revisão das duas stories e prova de exclusão interprocesso no host. `flock` cooperante por si só não prova ausência de processo antigo, outro host, escritor direto ou substituição do inode. O corte exige impedir transmissões, reconciliar operações em voo, recepção durável e replay, e serializar a fronteira entre último aceite e retomada; falha, conflito, quarentena, lock incerto ou evento ainda não aplicado mantém envio fechado. Não alegar atomicidade entre bancos SQLite WAL independentes: persistir marcador idempotente no banco principal, commit, e só depois concluir a intenção no spool; crash deve permitir replay seguro.

## Sequência sem ciclo

1. Aprovar contrato de componente privado e story de implementação local com fixtures; construir e testar spool/replay reais de biblioteca sem expor receptor.
2. Em paralelo estabilizar 1.1: saída de manutenção, fencing verificável e recuperação forward; não declará-la pronta para retomada de envio sem barreira de eventos.
3. Completar índice de tokens e integrar receptor + replay à contenção por contratos versionados; testar concorrência, ACK, queda, corte e falhas em múltiplos processos.
4. Resolver as escolhas operacionais e demonstrar chave recuperável, armazenamento/capacidade, lock e recuperação no ambiente escolhido; executar revisão independente.
5. Somente após gates específicos e autorização correspondente configurar/publicar e habilitar testes externos ou envios. A implantação, os gastos e a operação real permanecem ações distintas.

## Veredito PO de prontidão

**Story 0.2 permanece Draft/NO-GO**: seus dez ACs incluem receptor, barreira e retenção aprovadas, e as interfaces de manutenção/fencing de 1.1 ainda não foram demonstradas como estáveis. A 0.4 tampouco foi concluída, e a prova de 0.3 é exclusivamente sintética. Esta decisão não bloqueia preparar a menor fatia de biblioteca descrita acima nem autoriza iniciar código sem story `Ready`; não estima datas e não cria valores operacionais.
