# Adendo local à ADR-020 — contrato da Story 1.1.1

Data: 2026-12-03. Responsáveis: @architect / @data-engineer. Base: `9928e27`. Estado: contrato proposto para revisão QA e validação formal PO, suficiente para planejar a implementação local; não altera o status Draft/NO-GO da [Story 1.1.1](../stories/1.1.1.story.md).

Este adendo fecha decisões de schema, interfaces e ordenação que a [ADR-020](decisions/ADR-020-continuidade-independente-witness.md) deixou para o piloto. Não escolhe conta, região, serviço contratado, custódia, IAM ou protocolo produtivo novo. A implementação futura permanece sujeita ao GO formal PO. As Stories 1.1 e 0.2 conservam seus gates.

## 1. Separação de responsabilidades e reuso confirmado

- `spool-key-continuity-contract.mjs`: captura estrita, bytes canônicos, digests e validação de estruturas. Sem I/O, relógio, aleatoriedade, SDK, SQL ou capabilities.
- `spool-key-continuity-engine.mjs`: funções determinísticas que recebem registros e comandos capturados e retornam um plano CAS ou classificação. Um plano não executa escrita e não prova que os registros recebidos são atuais.
- Adapter durável **sintético**, restrito a `tests/helpers/`, executa o plano atomicamente em SQLite temporário, com transação, unicidade e sincronização antes de responder. Não converter uma lista de operações separadas em falsa atomicidade. Nenhum banco real ou migration operacional participa.
- Composição candidata `operational-spool-key-continuity.mjs`: nome proposto, não declaração de prontidão. Só deve disponibilizar factory de teste explicitamente identificada, recusando produção e Lambda. Construir internamente lock/árbitro/adapters fixos; interface de chamada recebe documentos, nunca SQL, callback de autorização, handle de banco ou declaração `success:true`.
- Reusar `buildOperationalSpoolKeyReservation`, `inspectOperationalSpoolKeyReservation` e `reconcileOperationalSpoolKeyReservation`: o `operationDigest` da origem é preservado como `sourceOperationDigest`, não recalculado por formato alternativo. Reusar parsers de registry, anchor de tabela e verificação witness. Não criar uma segunda autoridade de origem.

O piloto tem **uma instalação por domínio de continuidade**, conservadoramente serializada. Não afirma isolamento de múltiplos tenants nem paralelismo global. A autoridade de origem conserva seus namespaces e unicidade existentes.

## 2. Tipos e bytes canônicos

Todos os objetos têm exatamente os campos listados; opcionais são `null` explícito, nunca propriedade omitida. Rejeitar propriedade desconhecida, getter, proxy, prototype inesperado, array esparso, duplicação de chave JSON, número não inteiro e serialização não canônica. Reusar `capturePlainData`, `parseStrictJson` e o algoritmo de `canonicalSpoolWitnessDocumentBytes`: chaves de objetos ordenadas, arrays na ordem contratada, UTF-8 e LF final. Limites do piloto: os mesmos 8 MiB/16 níveis do contrato witness; coleções até 32.768 entradas, e falha fechada se excederem, sem truncamento. Testar esses limites; não interpretá-los como quota comercial.

`Id`: regex de identidade já usada no registry, `[A-Za-z0-9._-]{1,128}`. `Hash`: 64 hex minúsculos. `Uuid`: UUIDv4 minúsculo como a reserva atual. `U64`: decimal canônico em string, de 0 a 2^64−1; overflow recusa transição. `Time`: UTC ISO com milissegundos como o contrato administrativo atual. `HeadRef={revision:U64,digest:Hash}`. `Checkpoint={version:U64,digest:Hash}` é a cabeça global da **origem**, distinta da revisão do ledger independente.

Todo digest usa SHA-256 sobre prefixo ASCII de domínio mais bytes canônicos do documento: `posta/spool-key-continuity/<tipo>/v1\n`, com tipos distintos `anchor`, `head`, `intent`, `event`, `evidence`, `fence` e `observation`. Digests de protocolos existentes conservam seus bytes originais. Um digest de head exclui o próprio digest: `HeadRef.digest=H(head,HeadBody)`. Referências a documentos não substituem a validação de seus bytes.

### 2.1 Anchor fixo do ensaio

`Anchor={protocol,authorityDomainId,installationId,continuityIncarnationId,sourceTable,witness,configurationSha256,releaseSha256,initialCheckpoint,trustKeys}`:

- `protocol="POSTA_SPOOL_KEY_CONTINUITY_ANCHOR_V1"`.
- `authorityDomainId`, `installationId`, `continuityIncarnationId`: `Id`.
- `sourceTable`: exatamente `{account,region,tableName,tableId}`, validado por `captureFreshnessTableAnchor`; dados sintéticos no piloto.
- `witness={objectId,witnessId,namespaceIncarnationId}`: `Id` em cada campo.
- `configurationSha256`, `releaseSha256`: `Hash`; `initialCheckpoint`: `Checkpoint`.
- `trustKeys={administrativeKeySha256,auditorKeySha256,witnessKeySha256,continuityKeySha256}`: quatro `Hash` de SPKI DER. Papéis distintos; uma assinatura de um papel não satisfaz outro. O bootstrap da fixture gera chaves efêmeras e mantém pins fora das cópias restauradas.

O anchor é fixado uma vez pelo harness de instalação, fora do runtime normal. O cenário inicial deste piloto usa a gênese global de origem (versão 0) sem registry/material reservado; importar uma autoridade já populada exigirá recorte de bootstrap auditado distinto, não inferência de ausência. A criação do ledger inicial é um passo explícito do harness em diretório novo; runtime ausente ou parcial recusa, não recria schema. `continuityIncarnationId` e `namespaceIncarnationId` são identidades **simuladas**, não provas de conta/namespace reais. Troca de encarnação não é suportada como mutação normal neste V1: retirar o domínio e exigir cerimônia futura revisada; os testes provam recusa, não sucessão operacional.

### 2.2 Cabeça e registros persistentes

`HeadBody={protocol,anchorSha256,revision,phase,checkpoint,pendingAttemptId,terminalDirective,activeKeys,revokedKeys,lastEventDigest}`:

- `protocol="POSTA_SPOOL_KEY_CONTINUITY_HEAD_V1"`; `anchorSha256`: `Hash`.
- `phase`: `UNPROVISIONED|PENDING_BOOTSTRAP|CURRENT|PENDING_ADVANCE|REVOKED|RETIRED`.
- `revision`: `U64`, incrementada **uma vez por transação CAS bem-sucedida**, inclusive reserva e revogação, nunca por leitura/replay. Não confundir com incremento da cabeça de origem.
- `checkpoint`: último checkpoint confirmado, inicialmente `initialCheckpoint`. Em pendência, conserva a cabeça anterior; alvo existe no intento.
- `pendingAttemptId`: `Uuid` só em `PENDING_*`; nos demais estados `null`.
- `terminalDirective`: `null` ou `{commandId:Uuid,target:"REVOKED"|"RETIRED",intentDigest:Hash}`. É latch irreversível; durante pendência bloqueia novas operações e determina o destino da confirmação.
- `activeKeys` e `revokedKeys`: listas ordenadas por `(purpose,keyId)` de `{purpose,keyId,epochId,materialSha256,materialCommitment}`; `purpose=payload|dedup` como o registry spool, demais IDs/Hashes pelos tipos anteriores. Inicialmente vazias. CURRENT imediatamente após bootstrap conserva ambas vazias e não permite emitir material: o bootstrap instala a testemunha da cabeça global inicial, não fabrica um registry. Após primeiro avanço exige as duas entradas atuais validadas do registry. Chaves substituídas passam a revokedKeys; revogadas nunca voltam a ativas. MAIN/DLQ não são aceitos como `storeId=spool` nem seus materiais reaproveitados.
- `lastEventDigest`: `null` apenas na revisão 0; depois é o digest do evento da transação.

Armazenar separadamente: `HEAD`; `INTENT#attemptId`; `EVENT#revision`; `RESULT#attemptId`; `AUTH#authorizationNonce`; `MATERIAL#materialSha256`; `KEY#purpose#keyId`; `COMMAND#commandId` para revogações. `INTENT`, `EVENT`, `RESULT`, `AUTH`, `MATERIAL`, `KEY` e `COMMAND` são insert-only. O adapter não disponibiliza delete/reset/replace. Todo plano é aplicado em uma transação; colisão de qualquer índice desfaz todas as escritas. Chaves já existentes só podem ser reutilizadas como entradas atuais inalteradas verificadas pelo registry; índices de consumo são criados apenas para os materiais novos da reserva, com o mesmo critério do builder existente.

`Event={protocol,anchorSha256,revision,previousEventDigest,kind,intentDigest,previousHead,targetStateSha256,evidenceDigest}`. `kind=RESERVE|CONFIRM|REVOKE`; `evidenceDigest` é `null` para reserva e digest da evidência nos outros casos. `targetStateSha256` cobre HeadBody **sem** `lastEventDigest`; então calcular digest do evento, atribuir `lastEventDigest` e calcular HeadRef. Essa ordem evita ciclos de hash. História completa precisa ser contígua desde a revisão 0 e reconstruir a cabeça. Ausência/corrupção/registro extra divergente recusa; o piloto não presume que um snapshot parcial é completo.

## 3. Comandos, evidência e interfaces

### Reserva

`ReserveIntent={protocol,attemptId,action,anchorSha256,expectedHead,sourceOperationDigest,sourceOperationId,targetCheckpoint,targetRegistrySha256,newMaterials,authorizationNonce,issuedAt,expiresAt,originFence}`.

`protocol="POSTA_SPOOL_KEY_CONTINUITY_RESERVE_V1"`; `action=bootstrap|advance`; IDs de operação/tentativa são UUIDs. No avanço, `sourceOperationId` é o mesmo usado pelo builder de origem e `sourceOperationDigest`, `targetCheckpoint`, `targetRegistrySha256` e `newMaterials` vêm do resultado validado dele. Bootstrap observa a gênese de origem já fixada no anchor: `sourceOperationId=null`, `sourceOperationDigest=null`, `targetCheckpoint=initialCheckpoint`, `targetRegistrySha256=null`, `newMaterials=[]`; não finge uma nova reserva de materiais. A primeira reserva posterior introduz os materiais pelo caminho existente. `authorizationNonce`: `Hash`, consumido para sempre. Validade temporal conserva o máximo administrativo atual de 300 s.

`originFence={fenceDomainId,ownerInstanceId,scopeId,mode,predecessorScopeId}`: três `Id`; `mode=normal`; predecessor `null` na reserva. São vínculos de identidade, não prova de exclusão. O wrapper gera/deriva esses valores de sua sessão privada, não da requisição pública. `intentDigest=H(intent,ReserveIntent)` inclui tudo acima e não inclui desafio de transporte. O mesmo attemptId com qualquer byte de intenção diferente é conflito.

`planReserve(snapshot,intent,authorizationEvidence)` retorna plano ou recusa. O motor verifica assinatura administrativa e vínculos com anchor, prazo recebido como intervalo na evidência e derivação do plano da origem; nunca chama relógio ou rede. `authorizationEvidence` contém os bytes assinados e os documentos de reserva/registry necessários, não `authorized:true`. No adapter local, o intervalo é da fixture e é declarado simulado. Bootstrap só aceita `UNPROVISIONED`, avanço só `CURRENT` sem directive; CAS compara HeadRef completo. O plano grava intento/consumos/evento e a cabeça pendente antes de qualquer escrita simulada na origem/DO.

### Observação e reconciliação

`ObserveRequest={protocol,anchorSha256,challenge,attemptId}`; protocolo `POSTA_SPOOL_KEY_CONTINUITY_OBSERVE_V1`, desafio `Hash` novo; attemptId é UUID ou `null`. Observação pode consultar histórico expirado, sem chamar `planReserve` nem renovar autorização.

`classifyObservation(snapshot,request,sourceEvidence,witnessEvidence)` produz `view=UNPROVISIONED|PENDING|CURRENT_MATCH|TERMINAL|UNKNOWN`, HeadRef/checkpoint atuais quando verificáveis e `attemptStatus=ABSENT|PENDING|CONFIRMED|UNKNOWN`. Só retorna `ABSENT` após leitura completa e consistente do ledger simulado, não após timeout. `CONFIRMED` é inclusão histórica e pode coexistir com view TERMINAL ou UNKNOWN; nunca equivale a permissão atual. A resposta externa candidata é assinada, vincula challenge/anchor e usa begin/finish opaco com prazo monotônico de 5 s como a observação witness existente. O desafio não altera o intento estável.

### Confirmação

`ConfirmRequest={protocol,anchorSha256,attemptId,intentDigest,expectedHead,evidenceDigest}`; protocolo `POSTA_SPOOL_KEY_CONTINUITY_CONFIRM_V1`. `planConfirm(snapshot,request,evidence)` só conclui a tentativa pendente exata. `evidence` contém envelopes assinados do auditor e witness, seus bytes/hash, checkpoint observado, digest da operação/registry e binding de execução/reconciliação ao intento. A composição fixa constrói esses envelopes por leitura dos adapters; o chamador não entrega um booleano de sucesso. O engine verifica assinaturas/pins e documentos; prova apenas coerência com as raízes simuladas.

Bootstrap exige DO provisionado exatamente no initialCheckpoint. Avanço exige inclusão exata pelo inspector/reconciliador existente, índices e história completos e witness no checkpoint alvo. Head acima/abaixo do alvo, mesmo número com outro digest, cobertura parcial ou resposta ausente não confirma. Revisão não avança a partir de mero recibo. Guardar `RESULT#attemptId={intentDigest,confirmationEventDigest,checkpoint,evidenceDigest}` imutável. Confirmar atualiza checkpoint/keys e encerra pendência; termina `CURRENT` se não houver directive, ou `REVOKED/RETIRED` se houver. Nesse último caso revoga todas as chaves resultantes e não abre uma janela intermediária CURRENT.

### Revogação/retirada

`RevokeIntent={protocol,commandId,anchorSha256,expectedHead,target,reasonSha256,authorizationNonce,issuedAt,expiresAt,originFence}`; protocolo `POSTA_SPOOL_KEY_CONTINUITY_REVOKE_V1`, target `REVOKED|RETIRED`, reasonSha256 `Hash` sem texto livre. `planRevoke(snapshot,intent,evidence)` verifica autorização administrativa e evidência de aquisição/exclusão local. Neste V1 revoga/retira **todo o domínio**, sem revogação seletiva ou reativação.

Em CURRENT/UNPROVISIONED, transição terminal direta após exclusão. Em PENDING, grava directive/evento/consumo por CAS, conserva intento/checkpoint/phase e impede novos comandos, exceto observação e confirmação dessa tentativa. A pendência só termina após evidência de resultado; se impossível, permanece bloqueada. Não existe `abort→CURRENT`, timeout que libere material, reset ou novo genesis. Latch já existente só aceita replay exato; outra intenção é conflito, inclusive tentativa de substituir o motivo/target. Revogação não desfaz efeito passado nem garante cancelar I/O já enviado.

### Formatos de evidência do piloto

Para eliminar um ponto implícito das interfaces acima: `authorizationEvidence={signature,administrativePublicKeySpki,validityInterval,sourceArtifacts}`. `signature` é Ed25519/base64url canônico de 64 bytes sobre os bytes do intento com prefixo `posta/spool-key-continuity/authorize/v1\n`; SPKI DER em base64url canônico deve corresponder ao pin administrativo. `validityInterval={lowerMs,upperMs}` usa inteiros seguros, lower≤upper; para mutação nova exigir issuedAt≤lower e upper<expiresAt. É dado simulado do harness, não relógio confiável produtivo. Replay histórico não renova esse intervalo. `sourceArtifacts=null` no bootstrap/revoke; no avanço é `{reservationOptions,registryPublicKeySpki}`. reservationOptions tem os campos do builder existente exceto administrativePublicKey; registryRecords são seus bytes canônicos em base64url, e a composição decodifica a chave pública para o KeyObject esperado. Todos os campos são recapturados pelo builder, e os resultados devem coincidir integralmente com o intento. Não serializar KeyObject, função ou Buffer como JSON implícito.

`ConfirmationEvidence={audit,witness,sourceArtifacts,executionFence}`. `audit={payload,signature}`; payload exato `{protocol,anchorSha256,attemptId,intentDigest,sourceCheckpoint,sourceSnapshotSha256,sourceOperationDigest,witnessResponseSha256,executionFenceSha256}`, protocolo `POSTA_SPOOL_KEY_CONTINUITY_AUDIT_V1`. `witness` contém o envelope original de observação/recibo, em bytes canônicos base64url, validado pelo contrato witness existente; o hash deve corresponder. No avanço, sourceArtifacts contém as opções de reserva e o histórico completo exigido pelo reconciliador, com bytes explicitamente codificados; no bootstrap contém o snapshot completo da origem no initialCheckpoint. `sourceSnapshotSha256` é o hash dos bytes exatos desses artefatos. Auditor assina o payload com prefixo `posta/spool-key-continuity/audit/v1\n` e chave pinada distinta. `executionFence` usa os mesmos campos de originFence, admitindo `mode=recovery` e predecessorScopeId como descrito na seção 4. Verificar todos os vínculos; não deduzir autoria apenas da presença do digest. Assinatura e conjunto recebido ainda não provam cobertura real na AWS.

Na revogação, evidence é `{authorizationEvidence,executionFence}`; a prova de posse **não** é um campo booleano serializado. A composição privada só chama o planner/aplica plano dentro da exclusão e verifica guard antes/depois. No motor puro, esses registros são dados e o resultado continua sem autoridade. O verificador de observação usa os mesmos envelopes; prazo/desafio são verificados pela composição, não por um número fornecido pelo cliente.

### Resultados e CAS

Funções puras retornam `{classification,plan,diagnostics,gates}`; `classification=PLAN|EXACT_REPLAY|CONFLICT|BLOCKED|INVALID|UNKNOWN`, com `plan=null` exceto PLAN. Gates invariavelmente falsos: `authorityCurrent,materialUnique,materialWritePermitted,continuity,epochFresh,admission,ack,send`. Diagnósticos técnicos não carregam segredo ou capability. Exceções de parsing também são fechamento, nunca fallback de criação.

Plano tem campos exatos `{expectedHead,assertAbsent,insertRecords,nextHead}`: assertAbsent é lista ordenada de chaves lógicas, insertRecords é lista ordenada de `{key,value}` conforme os schemas de registros anteriores, nextHead é HeadBody. Não contém SQL arbitrário. O adapter valida chaves/valores/ausências derivados do comando, lê/compara HeadRef e faz compare-and-write atômico. Rejeição CAS não significa que outra tentativa venceu até observar o ledger. Falha/timeout após submeter commit resulta UNKNOWN, inclusive se o processo suspeita que nada foi gravado. Não limpar o intento, nonce ou índices. Nenhum componente pode rebasear expectedHead de comando assinado: conflito exige nova autorização explícita, sem alterar/reemitir a tentativa incerta anterior.

Replay de reserve/revoke verifica primeiro a existência e bytes do intento autenticado, depois o estado corrente; igualdade com comando antigo permite **somente** devolver estado histórico, mesmo após expiração. Ausente + expirado recusa nova gravação. Confirm repetido reconhece RESULT da mesma tentativa/intent/checkpoint, sem modificar evidenceDigest histórico; nova evidência equivalente pode observar o resultado, não sobrescrevê-lo. Desafios novos e evidências renovadas não criam nova tentativa. Nenhum resultado depende do prazo de idempotência de transporte.

## 4. Fence: composição local fechada

O mecanismo disponível é `createExperimentalLocalSerialArbiter` sobre `createExperimentalCooperativeGlobalLock`, que usa `acquireMaintenanceFence`/flock. **É exclusão cooperativa em um host**: não contém escritores legados, outros hosts, troca de diretório ou uma chamada externa já iniciada. O FD6 produtivo contém tipos próprios e capabilities opacas; não possui tipo de continuidade. Não adicionar um tipo genérico nem reutilizar `consent-grant` neste piloto.

A factory candidata recebe somente configuração fixture pinada e diretórios privados novos do ensaio. Ela constrói um único lock global e um árbitro por processo, todos apontando para o mesmo domínio físico de lock. Mantém as funções internas e capabilities inacessíveis. Todo participante — consulta usada para decisão, reserva, efeitos simulados, confirmação e revogação — entra nesse lock; não chamar o árbitro recursivamente. Ordem única: **lock global → transação ledger → transação origem → operação DO → transação ledger**; nunca conservar transação SQLite aberta durante await de outro adapter. Manter o lock global até o callback inteiro encerrar, não só até retornar a Promise.

Dentro da exclusão: verificar guard e pins; ler ledger inteiro e origens; reservar/observar tentativa; antes e depois de cada await e imediatamente antes de cada commit verificar o mesmo guard; aplicar somente efeito da tentativa ativa; produzir evidência; confirmar; verificar guard; responder. A tentativa que criou PENDING pode executar seus passos privados vinculados; **outra** tentativa não pode atravessá-lo. Uma consulta CURRENT_MATCH fora desse fluxo não produz capability reutilizável.

Em erro/resultado incerto, selar árbitro e preservar pendência. O lock cooperativo mantém posse até a operação local encerrar; os adapters do piloto não podem deixar child/Promise executando mutação depois da liberação. Queda do processo libera flock, mas não apaga PENDING. Recuperação usa processo novo, mesmo diretório/ledger, adquire a exclusão e só consulta/reconcilia a tentativa original. `executionFence` na evidência usa novo owner/scope, `mode=recovery` e `predecessorScopeId` do intento; não modifica `originFence` nem permite nova reserva. Se o adapter DO separado ainda tiver operação em voo, o harness precisa aguardar/encerrar e provar seu término antes de adotar. Ter adquirido flock não prova isso sozinho.

Revogação concorrente espera a operação que detém lock. Se ela terminar confirmada, revogar a cabeça confirmada por comando autorizado para essa HeadRef; se o comando recebido assinava outra cabeça, retornar conflito, sem rebase automático. Se deixar PENDING, gravar latch autorizado para essa cabeça após conter os participantes do ensaio. Requisição esperando lock não é revogação já persistida. Não retornar "revogado" antes do commit. Uma observação anterior, mesmo assinada e ainda dentro de 5 s, não permite operar depois da revisão/revogação atual.

## 5. Testes propostos e rastreabilidade

| Caso | Oráculo mínimo | AC |
| --- | --- | --- |
| Schema/canonicalização | Campos extras, getters/proxy, overflow, hash/identidade/propósito trocados e limite excedido recusados; vetores de bytes estáveis | 1, 6 |
| Evolução e história | Revisão +1 por CAS; checkpoint muda só na confirmação; evento sem ciclo; lacuna/extra divergente e mesma revisão com digest diferente recusados | 1 |
| Disputa multiprocesso | Dois candidatos sobre HeadRef idêntico: um intento vencedor e um conjunto de índices; perdedor não toca origem | 2 |
| Idempotência permanente | Mesmo intento após 10 min e depois de expirar só consulta/reconcilia; conteúdo/nonce/material reaproveitado diverge e recusa | 2, 3 |
| Matriz de crash | Matar antes/depois dos commits de reserva, origem, DO e confirmação; reabrir arquivos preservados; efeito único e nenhuma recriação automática | 3 |
| Revogação | CURRENT→terminal; PENDING+latch→confirmação terminal sem CURRENT intermediário; replay exato; cache antigo recusado; tentativa inconclusiva continua pendente | 5 |
| Interleavings | Barreiras controladas nos awaits; revogação espera exclusão; perda do guard sela composição; callback/Promise descartado não antecipa liberação | 5 |
| Restore isolado/conjunto | Restaurar origem/DO antigos mantendo ledger atual: cold start recusa; excluir/recriar/parcial e trocar namespace simulado também | 4 |
| Limite da hipótese | Restaurar ledger com pin externo diferente recusa; clone integral indistinguível é explicitamente **não detectável**, nunca PASS antirollback absoluto | 4 |
| Origem/observação | Recibo histórico não é cabeça atual; assinatura/papel/desafio/digest divergente ou timeout produz UNKNOWN sem mutação | 3, 4 |
| Fronteiras | Factory recusa production/Lambda; não expõe SQL/DB/callback; todos os gates falsos, MAIN/DLQ/SPOOL separados | 6 |
| Regressões/evidência | Suites existentes de reserva/reconciliação/witness/lock/árbitro; hashes, diretórios e fronteiras de falha registrados; lint/typecheck/test/build separados | 7 |

Arquivos de teste propostos: `tests/spool-key-continuity-contract.test.mjs`, `tests/spool-key-continuity-engine.test.mjs`, `tests/spool-key-continuity-recovery.test.mjs` e integração em `tests/spool-key-witness-workerd.test.mjs`. Fixtures SQLite/processo/driver devem ficar em `tests/helpers/` e portar no nome/metadata a natureza sintética. Testes com `assertHeld:()=>true` podem testar apenas algoritmo; não satisfazem a prova de exclusão entre processos.

## 6. Provas que continuam pendentes

Conta/custódia e seus poderes cruzados, identidade física de namespace/encarnação, assinatura e principal do auditor operacional, leitura fresca independente real, retenção do ledger, desastre da autoridade, isolamento físico de processos e integração FD6 produtiva continuam sem prova. O schema não cria essas propriedades. Uma assinatura fixture, UUID ou diretório pinado não demonstra custódia independente. SourceCut/ReplayCoverage/remoção da barreira/ACK/envio permanecem fora desta filha.

Este documento fecha o **desenho local proposto**; QA deve revisar especialmente replay expirado, atomicidade, latch de revogação e adoção pós-crash. PO deve validar formalmente a story e corrigir sua referência documental agora integrada, sem tomar este adendo como aceite funcional. A File List desta alteração contém somente este arquivo. Nenhum código produtivo, story concorrente ou recurso externo foi modificado; os testes acima são propostas, não execuções.
