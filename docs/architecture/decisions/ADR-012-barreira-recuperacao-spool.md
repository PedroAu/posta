# ADR-012 — Barreira de recuperação do spool após falha ou reinício

**Data:** 2026-11-04  
**Estado:** proposta arquitetural para implementação, revisão de dados/segurança e QA; não habilita receptor, ACK ou envio.  
**Escopo:** Story 0.5 e futura integração da 0.2. Complementa a [ADR-011](ADR-011-spool-core-contract.md), a [ADR-009](ADR-009-ingresso-duravel-local.md), a [ADR-007](ADR-007-saida-manutencao.md) e o [diagnóstico de incerteza](../../qa/story-0.5-uncertain-spool-diagnostic-20261104.md).

## Problema e decisão

Uma tentativa de escrita pode falhar antes de deixar qualquer byte durável. Após reinício, esse disco pode ser indistinguível de um spool saudável que nunca recebeu a tentativa. Um flag `poisoned` em memória, varrer envelopes, contar linhas, verificar WAL ou observar `integrity_check=ok` não demonstram ausência de pedidos perdidos nem de processos ainda operando. Por isso a primitiva atual retorna `clean:false` e não está apta a autorizar retomada.

Adotar uma **barreira de recuperação com estado durável pessimista, checkpoint verificável e fencing externo mantido durante a decisão e seu uso**. A biblioteca pode implementar o protocolo com atestador fake em fixture; sem um atestador independente e lock comprovados no ambiente real, não há `clean` operacional, ACK externo nem retomada. O checkpoint comprova somente o estado observado sob as condições e fontes explicitamente cobertas; não cria nem comprova pedidos que não foram recebidos ou persistidos.

## Fronteiras e propriedades

1. Um supervisor confiável fornece identidade de instalação, identidade física da store e WAL/SHM, catálogo/schema, chaves históricas e política versionada, lock global exclusivo e uma prova externa de fencing. A prova é verificável por autoridade independente do banco restaurável e vincula instalação, recurso físico, geração monotônica de fencing, escopo, emissor, validade e proteção contra replay. Booleano ou callback escolhido por cliente HTTP, PID, idade, `flock` cooperante isolado ou flag no mesmo backup não são prova de fencing. Sem implementação de autoridade real, o verificador de produção deve recusar; fake só no teste.
2. O controle externo deve impedir que **todos** os receptores, replayers, workers, processos antigos, escritores diretos e outros hosts que possam afetar a store ou iniciar transmissão concorram durante a reconciliação e a decisão. A identidade e a integridade do lock, do diretório e dos arquivos devem permanecer verificáveis, não apenas ser consultadas no início. Verificação de pathname/inode não elimina TOCTOU descrito na ADR-011. Se não for possível impor ou comprovar a exclusão, manter a barreira fechada.
3. Todo caminho cooperante de admissão, replay, resolução de conflito e transmissão respeita uma mesma ordem de locks documentada; a barreira global domina o lock por identidade e as transações spool/principal. A prova de uma operação isolada não cobre um caminho que a ignore. Nenhum serviço real está autorizado por este desenho.
4. Há pelo menos três estados lógicos duráveis, vinculados à instalação e geração da store: `UNCERTAIN` (padrão no bootstrap/restart/restauração), `RECONCILING` e `CHECKPOINTED`. Ausência, schema inválido, estado desconhecido, falha de leitura/commit, geração alterada ou checksum divergente significa `UNCERTAIN`. `CHECKPOINTED` é uma evidência de uma fronteira, não uma licença persistente para operar após reinício, restauração ou perda do lock.
5. Uma prova externa de continuidade/frescor deve detectar restauração ou clone de uma versão anterior do spool **fora do próprio backup**, incluindo geração de fencing e epoch de chaves. Sem autoridade capaz de distinguir ambos, o spool restaurado permanece incerto e a escrita criptográfica segue as regras de rotação da ADR-011. Uma contagem ou UUID restaurado dentro do spool não é âncora independente.

## Protocolo proposto

### 1. Abertura pessimista e intenção anterior à operação

Antes de aceitar trabalho que possa resultar em alteração ou confirmação, o coordenador adquire a exclusão exigida e registra transacionalmente uma transição `UNCERTAIN` e um identificador único de tentativa com geração de fencing atual. **Só após commit confirmado** dessa marca pode executar o trabalho correspondente. Se esse commit for incerto, não executar a operação e não confirmar sucesso; o processo permanece fechado. Antes de abrir novamente para trabalho ou de consultar `clean`, a composição precisa comprovar que todos os escritores usam esse protocolo, inclusive após crash. Qualquer mutação subsequente invalida o checkpoint de forma atômica com sua admissão; uma API direta ao banco ou callback confiável não verificado que a contorne invalida toda a garantia.

Essa marca pode registrar uma tentativa cujo trabalho nunca começou: é falso positivo seguro. Se nem a marca puder ser gravada, não há operação aceita nem sucesso. A própria falha pode ser invisível após restart; a reabertura pessimista e a autoridade externa impedem tratar esse silêncio como checkpoint válido. Nenhum contador local consegue recuperar uma requisição que o sistema não recebeu ou não confirmou.

### 2. Fencing, inspeção e reconciliação

Com manutenção ativa e gates de envio explicitamente desligados, o supervisor estabelece fencing, mantém o lock global e registra `RECONCILING` com geração e identidade vinculadas à prova. Depois, em snapshots consistentes, verifica integridade, schema/ledger/checksums, instalação, identidade dos arquivos, estado de nonces/epochs, capacidade e acesso às chaves históricas; autentica **todos** envelopes necessários, sem expor payloads. Conta `pending`, `quarantine`, conflitos e falhas de chave; examina no banco principal marcadores de replay, efeitos e resultados incertos.

Reprocessar apenas intenções autenticadas e autorizadas, com marcador e efeito no mesmo `BEGIN IMMEDIATE` principal; confirmar `applied` no spool somente após commit principal, conforme ADR-011. Um crash entre commits deve ser repetido de modo idempotente. Uma operação aplicada cujo spool permanece pendente não se transforma em novo efeito. `pending`, conflito, quarentena não resolvida, falha de autenticação/chave, tentativa ou chamada externa não reconciliada mantém barreira fechada. Falha ao persistir quarentena é erro incerto: não depender de flag em memória para liberar outro processo.

### 3. Cobertura externa e checkpoint

O supervisor deve anexar evidências verificáveis das fontes que de fato podem demonstrar continuidade: intervalo/geração de roteamento observado, IDs/cursor de mensagens quando o provedor os disponibiliza, confirmação de DLQ e sua drenagem quando aplicável, inventário de chamadas em voo e resultados comprovados. A política de retry de SNS é finita; cliente de one-click pode não repetir `503`. Se houve janela de indisponibilidade e não há evidência suficiente, registrar **lacuna não resolvida** e continuar fechado; não inventar ID, evento, entrega ou zero ausências. O protocolo não exige afirmar que a origem possui cursor quando ela não o oferece. Tratamento humano de solicitação perdida, caso exista, exige evidência e política aprovadas, não supressão por aproximação.

Sob a mesma exclusão, e após conferir todos os critérios, persistir checkpoint em transação `BEGIN IMMEDIATE` do spool contendo: versão do protocolo, IDs opacos de instalação/store, geração/fencing, schema e catálogo/checksums, epoch de chave, política, geração de admissão e contagens/digests dos registros verificados, identificador/digest das evidências externas, cursor/cobertura quando existente e instante. Não incluir segredo, token, email, payload ou material de prova sensível. A definição física e migration são responsabilidade de dados; os campos aqui são invariantes, não schema implantado.

O checkpoint precisa ser vinculado a uma confirmação independente da autoridade de fencing/frescor, com anti-replay e tolerância a crash entre autoridade e SQLite. **Não existe transação atômica presumida entre os dois:** se a confirmação externa, commit SQLite ou verificação posterior for incerta ou houver crash entre etapas, voltar a `UNCERTAIN` e refazer a reconciliação; nunca inferir o lado que venceu. Um protocolo candidato: reservar uma geração externa única e vinculada à store; persistir checkpoint `prepared` no spool; autoridade valida hash e confirma essa geração; persistir `committed` com referência à confirmação; revalidar autoridade e hash. Apenas ambos os lados correspondentes, sob lock ainda mantido, satisfazem a prova. A confirmação deve ser não reutilizável noutro banco, clone, geração ou janela. Nenhuma rotina de aplicação ou booleano fake prova autenticidade externa.

### 4. Decisão de retomada e novas entradas

Uma operação `evaluateCutover` não devolve booleano reutilizável: sob o lock global e fencing ainda válidos, ela revalida checkpoint `committed`, autenticidade/frescor externo, schema e identidades, geração atual, versão de política, continuidade de chaves, evidência de fontes, zero pendências/quarentena/conflitos, banco principal reconciliado, manutenção, chamadas em voo e gates. A decisão é vinculada a essa geração e à operação que a consome; falha, expiração ou divergência deixa tudo bloqueado. Qualquer tentativa de gravação, novo pedido, alteração de política/chave/schema, restore, reinício, perda ou substituição do lock/fencing invalida a decisão antes de seu efeito. O worker só pode iniciar transmissão enquanto segura a barreira e revalida elegibilidade, como ADR-009; liberação de manutenção **não** habilita gates nem autoriza campanha.

Em vez de afirmar que um `clean=true` salvo é atual, uma API diagnóstica deve separar `integrityVerified`, contagens e `coverage` de uma capacidade efêmera de decisão validada sob lock. Fora da seção crítica, após restart ou sem autoridade, informar `clean:false`/`not_verified`. A semântica de `clean` existente na primitiva deve continuar conservadora até integração completa, com callers migrados e testes.

## Testes obrigatórios e observabilidade

| Cenário | Resultado exigido |
| --- | --- |
| Falha/commit incerto antes da marca; crash após marca, antes do evento, após evento ou checkpoint | Nenhuma confirmação falsa; restart começa `UNCERTAIN`; checkpoint incompleto não libera. |
| Falha de escrita de quarentena e processo reiniciado/outra conexão | Nenhum processo relata limpo ou aceita cutover; erro não é omitido; nova reconciliação requer fencing. |
| Replay com crash antes/depois dos commits dos dois bancos | No máximo um efeito no principal; spool pendente até marcador ser confirmado; divergência entra em quarentena. |
| Corrida entre novo ingresso, replay, checkpoint, início de envio e expiração/substituição de lock | Um único lock/geração serializa o corte; nova entrada invalida a prova antes de reconhecimento; não há transmissão após ACK sem replay. |
| Restauração de backup antigo, clone, rollback do contador ou prova replayada | Autoridade independente detecta ou recusa; epoch antiga apenas leitura e nova chave materialmente distinta antes de escrita. |
| Chave histórica ausente, envelope adulterado, `SQLITE_BUSY/FULL/IOERR`, sync/commit incertos ou lock falso | Falhar fechado sem plaintext/segredos; distinguir injeção de falha física; não declarar spool limpo. |
| Falta de cobertura para intervalo com 503, DLQ/cursor indisponível, processo antigo ou host não cooperante | `coverage=unknown`/lacuna, sem ACK fictício e sem cutover; explicitar necessidade de reconciliação externa. |
| Dois processos, troca de inode/WAL/SHM, perda de lock, timeout e restart | Nenhum token de checkpoint antigo pode ser consumido; demonstrar as fronteiras de isolamento efetivamente exercitadas. |

Testes em subprocessos e fixtures independentes devem forçar as fronteiras com barreiras determinísticas e registrar hashes. Fakes devem validar escopo, expiração, replay e indisponibilidade de prova, mas não representar autoridade real. Medir custo da varredura, lock e retenção da barreira com 15 mil contatos sintéticos, sem extrapolar a SLA. Evidências e logs devem conter apenas IDs opacos, gerações, contagens, digests e motivo redigido. A definição de RPO/RTO, retenção, canais de atendimento e autoridade de chaves/fencing não é decidida aqui.

## Limites e handoff

O banco privado sozinho não distingue uma requisição não persistida de uma requisição inexistente, nem prova que um host antigo parou. A arquitetura não pode corrigir essa ausência lógica com uma tabela local. Para o uso real, o operador precisará de mecanismo externo comprovável, fonte de reconciliação suficiente e procedimentos de exclusão/recuperação aprovados; caso contrário, manter envio fechado e reportar a lacuna. A prova sintética não comprova VFS, perda de energia, disponibilidade de rede, DLQ, privacidade legal ou operação em produção.

@data-engineer deve definir schema e transições versionadas; @dev deve integrar a barreira a todos os entry points e implementar protocolo testável; @qa deve executar adversários entre processos e falhas entre as autoridades; @po deve reconciliar a story com os critérios e decisões abertas. Esta ADR não modifica Story 0.5 ou status e não substitui revisão independente nem autoriza implantação, gastos ou envio.
