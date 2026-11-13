# ADR-013 — Composição obrigatória do spool e da barreira de recuperação

**Data:** 2026-11-04  
**Estado:** proposta para revisão de arquitetura, segurança, dados e QA; não implementada e não autoriza ativação.  
**Escopo:** núcleo local da Story 0.5. Complementa [ADR-011](ADR-011-spool-core-contract.md) e [ADR-012](ADR-012-barreira-recuperacao-spool.md). Responde à [rechecagem de fencing](../../qa/story-0.5-recovery-fence-recheck-20261104.md).

## Problema e decisão

Hoje um consumidor que recebe `db` pode criar o spool ou replay diretamente, sem passar pela barreira. Uma função `assertFence` entregue a um callback também é opcional: não há garantia de que os commits internos a chamem. A decisão proposta é **uma única raiz de composição confiável**, que abre e mantém as conexões privadas, monta barreira, spool e replay e expõe somente operações de domínio. Cada mutação interna exige uma capacidade opaca de tentativa ativa, verificada pelo próprio módulo no limite de commit. O consumidor normal nunca recebe conexões, factories internas, capacidade ou callbacks executados dentro da barreira.

Isso estabelece uma fronteira de cooperação do código da aplicação, não uma sandbox JavaScript. Código arbitrário no mesmo processo, um administrador, alguém com acesso direto ao banco/arquivos ou um consumidor que já reteve `DatabaseSync` pode executar SQL por fora. Nenhum `WeakSet`, export map ou teste consegue impedir esse ator. A composição operacional só é elegível se a aplicação entregar a posse exclusiva das conexões à raiz, todas as rotas legítimas usarem a fachada e o ambiente impedir ou detectar escritores não cooperantes conforme atestado independente. Uma conexão já entregue a um consumidor não pode ser tornada exclusiva retroativamente: fechar o processo antigo e reabrir sob a nova composição é pré-condição, sem presumir que isso foi feito. Sem essa evidência, `clean` permanece falso.

**Topologia de servidor único:** a [ADR-014](ADR-014-isolamento-servidor-unico.md) coloca esta raiz no coordenador separado do receptor, com IPC autenticado e domínio limitado. A posse exclusiva referida aqui abrange as conexões abertas pela raiz e as mutações de spool/ingresso/replay; a aplicação pode ter outra conexão ao banco principal para demais funcionalidades somente se todas as mutações relevantes estiverem mapeadas e cooperarem com a exclusão e a barreira. Esta distinção não concede acesso SQL ao receptor nem prova exclusão dos escritores externos. O desenho de IPC e o mecanismo que garante fence durante o commit estão propostos, não implementados nem validados em host.

## Interface pública e posse

Contrato ilustrativo, sem aprovar nomes de implementação:

```js
const intake = await openManagedIntake(trustedBootstrapConfig);
await intake.persistIntent(validatedIntent);
await intake.replayPending({ limit });
await intake.inspectRecovery(); // diagnóstico; nunca concede permissão reutilizável
await intake.close();
```

`openManagedIntake` aceita referências de configuração fornecidas pelo bootstrap confiável, valida as condições do ADR-011 e abre internamente spool e banco principal. Rejeita `db`, adaptador SQL arbitrário, função `withLock`, verificador e capability fornecidos pelo consumidor de domínio, inclusive sob aliases. A configuração de autoridade é resolvida por registrador interno confiável, não por um booleano ou objeto que o consumidor classifica como real. Erro de configuração, posse, identidade física, isolamento, chaves, política ou autoridade falha fechado. A fachada retorna apenas dados mínimos e cópias imutáveis; nunca expõe transações, objetos SQLite, segredos, provas ou um método genérico `run`/`withAttempt`. `close` invalida tentativas e referências internas antes de fechar.

As factories atuais de `spool-store.mjs`, `replay.mjs` e `recovery-barrier.mjs` tornam-se detalhes internos da composição; migrar todos os callsites legítimos e remover exports públicos correspondentes. `package.json` exports e checagem de dependências no CI ajudam a evitar uso acidental, mas imports relativos e acesso ao filesystem por código host continuam possíveis. Não apresentar isso como controle de segurança para código malicioso no mesmo processo. O adaptador principal deve ser construído internamente e suportar atomicidade do efeito e marcador no mesmo banco; um adaptador arbitrário passado pelo consumidor não satisfaz o contrato.

## Tentativa, fence e commit

A raiz cria a tentativa enquanto detém o lock global exclusivo e obtém prova específica da autoridade externa para instalação, geração, identidade dos bancos, escopo e época. O verificador confiável valida autenticidade, continuidade, escopo, validade e revogação; falha ou resposta ambígua invalida a tentativa. Ela inicia `UNCERTAIN` de forma durável, antes de qualquer operação elegível. Uma capability é criada em closure privada, marcada em `WeakSet` por instância e associada à tentativa, época, escopo e contexto de transação. Não é serializável, transferível entre instâncias nem reutilizável após término, erro, revogação ou fechamento. Nenhuma capability é devolvida pela fachada. Um token forjado, escopo incorreto, reentrada, callback repetido ou promessa onde se exige sequência síncrona falha fechado.

Pseudocontrato interno:

```text
attempt = barrier.beginUnderExclusiveLock(scope)  // privado
barrier.requireActive(attempt, scope)
transaction.begin()
... mutações de domínio e incremento de data_seq ...
barrier.beforeCommit(attempt, transaction, scope)
transaction.commit()
barrier.afterCommit(attempt, scope)
// somente após confirmação durável e verificações pertinentes, retornar resultado interno
```

O próprio guard de transação, e não o chamador externo, executa as verificações. Aplicá-las a **cada** commit: reserva de nonce, intenção/deduplicação, conflito/quarentena, efeito e marcador no principal, marca de replay no spool e registros de checkpoint. Leituras que influenciam uma mutação ocorrem sob o mesmo lock e escopo. A ordem é lock global → lock por identidade → transação no banco necessário; commits nos dois bancos continuam distintos. A tentativa deve permanecer válida até o fim da operação e antes de qualquer resultado de sucesso. Em erro, timeout, perda de lock, exceção ou commit incerto, invalidar a tentativa, não produzir sucesso/ACK e manter `UNCERTAIN`; uma gravação eventual é reconciliada por idempotência. Verificação após commit pode detectar perda, mas não desfaz commit já confirmado.

**Janela crítica:** verificar imediatamente antes/depois do `COMMIT` não impede perda de fence entre verificação e commit. Para afirmar exclusão real, o mecanismo operacional deve assegurar que o lock não seja revogado independentemente enquanto o commit está em curso, ou que o próprio armazenamento imponha a época de fence atomicamente na mesma transação. Uma callback fake, lease revogável sem acoplamento ao armazenamento, relógio ou comparação em memória não prova isso. Caso essa propriedade não seja demonstrada para os dois bancos e todos os escritores, a composição pode ser testada, mas não habilita limpeza nem operação. A reconciliação de um commit que ocorreu após perda da autoridade deve permanecer incerta.

## High-water e checkpoint

Cada banco mantém `data_seq` monotônico transacional, com representação e limite definidos na migração revisada. Toda alteração relevante para ingresso, replay, nonce, conflito, quarentena, marcadores e mudanças de política/chaves/esquema incrementa a sequência no mesmo commit; overflow, regressão, valor ausente ou falha de incremento bloqueia. Metadados internos de checkpoint usam versão separada para não invalidar circularmente o `data_seq`; sua integridade também é validada. A migração exata, contagem e recuperação de dados existentes exigem revisão do responsável por dados, sem `CREATE IF NOT EXISTS` como prova de compatibilidade.

Sob lock global e fence válidos, construir snapshot canônico versionado que vincule instalação, identidades e geração dos dois bancos, época de fence, sequências, versões de esquema/política/chave, contagens e digest de intenções pendentes, conflitos, quarentenas e marcadores, resultado da verificação de integridade e digest da cobertura de todas as fontes. Não colocar payload, endereço, segredo ou prova sensível no snapshot/log. A sequência não comprova que eventos externos não vistos inexistem: a cobertura de fontes, ausência de lacunas e continuidade devem ser evidenciadas por autoridade independente, como exige o ADR-012. Também não se deve supor que contagens iguais provam igualdade dos registros.

A autoridade independente reserva geração vinculada ao digest; registrar checkpoint `PREPARED` no spool; confirmar externamente a mesma reserva; registrar `COMMITTED`; reler sequências, cobertura, autoridade e fence antes de qualquer decisão no mesmo escopo exclusivo. A confirmação externa e os commits SQLite não são atômicos entre si. Crash ou erro em qualquer estágio, confirmação incerta, mudança de sequência/cobertura, perda de lock, restauração ou clone obriga `UNCERTAIN` e reconciliação; jamais reaproveitar `PREPARED` ou `COMMITTED` como permissão após reinício. A autoridade externa deve detectar regressão/restauração e geração duplicada; se não houver evidência suficiente, bloquear e aplicar a estratégia de chaves do ADR-011. O checkpoint é evidência de um instante, não um booleano portátil de liberação.

Mesmo quando os critérios forem comprovados, uma futura decisão de cutover deve ser consumida dentro da seção exclusiva e integrada ao controle de transmissão em ADR/Story próprios; `inspectRecovery()` não fornece permissão reutilizável e este ADR não habilita envio. Enquanto não houver autoridade e exclusão reais verificadas, toda superfície de diagnóstico apresenta `clean: false`, inclusive quando testes sintéticos completam o protocolo.

## Plano de patch e teste

1. Introduzir a raiz privada e inventariar/migrar consumidores; retirar acesso público às factories e remover injeção de `db` pelo consumidor. Não iniciar simultaneamente uma versão antiga que ainda possa escrever.
2. Encapsular capacidade, lock, verificações e guard de transação; instrumentar todos os commits, inclusive os intermediários, e invalidar a tentativa no primeiro erro. Não mudar a semântica de deduplicação, preservação de conflito ou política de reinscrição aprovada.
3. Versionar e migrar ledger/sequências de ambos os bancos com revisão de dados; ligar snapshot e protocolo de checkpoint a um adaptador de autoridade autenticada. Sem adaptador real provisionado e comprovado, manter o modo não operacional.
4. Manter doubles determinísticos no harness de teste isolado, construído diretamente a partir dos módulos internos de teste e sem flag, ambiente ou opção pública que habilite fake em produção. Os resultados sintéticos não podem originar `clean: true` operacional. Testar explicitamente que configuração fake, prova fabricada e autoridade ausente não produzem limpeza.
5. Testar consumidor normal com `db` fornecido: composição rejeita e nenhum commit ocorre; testar imports/callsites proibidos em CI. Documentar em teste negativo que SQL direto por quem já detém conexão continua possível e invalida a hipótese de exclusividade, sem alegar prevenção técnica inexistente.
6. Injetar perda de lock ou revogação antes de cada commit e verificar rollback, ausência de sucesso e estado incerto; perder imediatamente após commit principal e verificar que não há ACK do spool, que retry consulta marcador e não duplica efeito. Simular perda durante commit: resultado necessariamente incerto, não alegar rollback; recuperar e reconciliar. Repetir em processos/conexões distintas quando houver lock real, além dos doubles.
7. Testar capability forjada, vencida, de outra instância/escopo, reutilizada ou com reentrada; exceções do verificador, callback duplicado e commit incerto. Testar interrupção após cada estágio de checkpoint, mudança de `data_seq`, cobertura incompleta, divergência de digest, regressão/clone, overflow e reinício. Verificar que nenhum caminho retorna `clean: true` com autoridade fake ou ausente.

Auditar identificadores opacos, épocas e transições sem conteúdo sensível. Medir custo de varredura completa durante recuperação; não presumir que uma verificação integral a cada mensagem seja aceitável. Testes locais de doubles e processos demonstram apenas as condições reproduzidas, não a exclusão real no host, a autoridade externa ou a durabilidade do filesystem.
