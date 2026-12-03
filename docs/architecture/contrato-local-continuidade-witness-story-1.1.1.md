# Adendo local à ADR-020 — contrato da Story 1.1.1

Data: 2026-12-03. Responsáveis: @architect / @data-engineer. Base: `9928e27`. Estado: contrato proposto para revisão QA e validação formal PO. B1 identificou schemas persistentes incompletos em `86d230e` e, após `4ed08d3`, resposta autenticada ainda implícita. Esta versão especifica ambos para **nova revisão**, sem declarar B1 encerrado ou implementação liberada. Não altera o status Draft/NO-GO da [Story 1.1.1](../stories/1.1.1.story.md).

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
- `witness={objectId,witnessId,observerKeyId,namespaceIncarnationId}`: `Id` em cada campo. observerKeyId é o identificador exigido pelo protocolo witness existente; não substitui o pin criptográfico.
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

`Event={protocol,anchorSha256,revision,previousEventDigest,kind,intentDigest,previousHead,targetStateSha256,evidenceDigest}`; tipos e literal do protocolo estão na tabela normativa abaixo. `targetStateSha256=H(state,HeadBody sem lastEventDigest)`, usando o domínio adicional `posta/spool-key-continuity/state/v1\n`; então calcular H(event,Event), atribuir lastEventDigest e calcular HeadRef. Essa ordem evita ciclos de hash. Não há EVENT#0: o primeiro evento tem revisão 1, previousEventDigest=null e previousHead referente à gênese. História completa reconstrói a cabeça desde a revisão 0. Ausência/corrupção/registro extra divergente recusa; o piloto não presume que um snapshot parcial é completo.

### 2.3 Schema normativo dos registros (correção B1)

Nesta seção `C(x)` significa os bytes canônicos UTF-8/LF definidos na seção 2. `B64` é string base64url sem padding com round-trip exato; tamanho dos bytes decodificados também respeita o limite do documento. `Signature` é B64 decodificando exatamente 64 bytes. `Spki` é B64 que decodifica uma chave pública Ed25519 DER/SPKI, com reexport DER byte a byte igual. `Purpose=payload|dedup`; `Material={purpose:Purpose,keyId:Id,epochId:Id,materialSha256:Hash,materialCommitment:Hash}`. ReserveIntent.newMaterials usa lista de 0 a 2 Material, ordenada payload antes de dedup; zero somente bootstrap. Ativos são ordenados pelo mesmo Purpose e depois keyId; revogados por esse par, sem duplicatas. Para todas as demais chaves/string, ordenação é comparação dos bytes UTF-8, nunca localeCompare.

O adapter persiste chave textual exata e `valueBytes=C(value)`, não um objeto JSON reserializado pelo driver. A leitura decodifica com parser estrito, verifica `C(parsed)===valueBytes` e o schema discriminado pela chave. A chave não integra C(value); seus componentes precisam coincidir com os campos internos e a derivação indicada abaixo. Nenhum registro admite campos adicionais.

| Chave exata | Valor com todos os campos e tipos |
| --- | --- |
| `ANCHOR` | Anchor da seção 2.1, imutável; H(anchor,Anchor) deve igualar o pin externo do harness |
| `HEAD` | HeadBody da seção 2.2; campos revision/checkpoint/listas conforme tipos acima |
| `INTENT#<attemptId>` | `{protocol:"POSTA_SPOOL_KEY_CONTINUITY_INTENT_RECORD_V1",anchorSha256:Hash,attemptId:Uuid,intentDigest:Hash,intent:ReserveIntent,authorizationEvidence:AuthorizationEvidence}` |
| `COMMAND#<commandId>` | `{protocol:"POSTA_SPOOL_KEY_CONTINUITY_COMMAND_RECORD_V1",anchorSha256:Hash,commandId:Uuid,intentDigest:Hash,intent:RevokeIntent,evidence:RevokeEvidence}` |
| `AUTH#<authorizationNonce>` | `{protocol:"POSTA_SPOOL_KEY_CONTINUITY_AUTH_RECORD_V1",anchorSha256:Hash,authorizationNonce:Hash,ownerKind:"RESERVE"|"REVOKE",ownerId:Uuid,intentDigest:Hash}` |
| `MATERIAL#<materialSha256>` | `{protocol:"POSTA_SPOOL_KEY_CONTINUITY_MATERIAL_RECORD_V1",anchorSha256:Hash,attemptId:Uuid,intentDigest:Hash,sourceOperationDigest:Hash,material:Material}` |
| `KEY#<purpose>#<keyId>` | `{protocol:"POSTA_SPOOL_KEY_CONTINUITY_KEY_RECORD_V1",anchorSha256:Hash,attemptId:Uuid,intentDigest:Hash,sourceOperationDigest:Hash,material:Material}` |
| `EVENT#<revision>` | `{protocol:"POSTA_SPOOL_KEY_CONTINUITY_EVENT_V1",anchorSha256:Hash,revision:U64,previousEventDigest:Hash|null,kind:"RESERVE"|"CONFIRM"|"REVOKE",intentDigest:Hash,previousHead:HeadRef,targetStateSha256:Hash,evidenceDigest:Hash|null}` |
| `RESULT#<attemptId>` | `{protocol:"POSTA_SPOOL_KEY_CONTINUITY_RESULT_V1",anchorSha256:Hash,attemptId:Uuid,intentDigest:Hash,checkpoint:Checkpoint,confirmationRevision:U64,confirmationEventDigest:Hash,evidenceDigest:Hash,evidence:ConfirmationEvidence}` |

Prefixos/sufixos são concatenados literalmente, sem escape, case folding ou zero-padding. Id não admite `#`; UUID e Hash já são canônicos. EVENT#revision exige revisão >0. Não existem outros namespaces neste adapter. ANCHOR/HEAD são criados juntos apenas pelo harness; HEAD é o único registro atualizável. Snapshot exato: `{protocol:"POSTA_SPOOL_KEY_CONTINUITY_SNAPSHOT_V1",anchor:Anchor,head:HeadBody,records:Array<{key:string,value:RecordValue}>,publicKeys:PublicKeys}`. records contém **todos** os registros imutáveis de INTENT/COMMAND/AUTH/MATERIAL/KEY/EVENT/RESULT, exclui ANCHOR/HEAD, ordena por chave e recusa duplicatas. PublicKeys é exatamente `{administrativePublicKeySpki:Spki,auditorPublicKeySpki:Spki,witnessPublicKeySpki:Spki,continuityPublicKeySpki:Spki}` e cada SHA-256 dos bytes DER deve igualar seu pin no anchor. Snapshot é dado de entrada do engine, não atestado de completude; a composição precisa capturá-lo em uma única transação do adapter.

Invariantes verificadas por reconstrução, não apenas por formato:

- anchorSha256 é o mesmo H(anchor,Anchor) em todos os registros; IDs/digests de INTENT/COMMAND coincidem com seus documentos; assinatura e sourceArtifacts são revalidados. A evidência original persistida nunca é sobrescrita por replay.
- Cada AUTH tem exatamente um proprietário INTENT ou COMMAND, mesmo nonce/digest/ID. Não pode pertencer a ambos. Cada operação reserva seus AUTH, INTENT/COMMAND e EVENT na mesma transação.
- MATERIAL/KEY aparecem aos pares para cada **novo** Material do intento de avanço, iguais em todos os campos exceto protocol, e sourceOperationDigest coincide com o intento. Não são criados no bootstrap. Nenhum índice órfão/extra/missing é tolerado; consumo sobrevive a revogação.
- EVENT.kind=RESERVE usa o digest do INTENT e evidenceDigest=null; CONFIRM usa o mesmo digest e H(evidence,ConfirmationEvidence); REVOKE usa digest do COMMAND e H(evidence,RevokeEvidence). Só o primeiro evento admite previousEventDigest=null. O evento de cada transação deriva o estado pelo comando, não por um targetStateSha256 arbitrário recebido.
- Cada RESULT tem um único evento CONFIRM na confirmationRevision, com digest, checkpoint, evidência e intento coincidentes. Confirmação grava RESULT+EVENT+HEAD atomicamente; não há RESULT para revogação. Replays de revogação consultam COMMAND/evento/HEAD.
- Gênese tem revision="0", phase=UNPROVISIONED, checkpoint=initialCheckpoint, listas vazias e pendingAttemptId/terminalDirective/lastEventDigest=null. Eventos devem reproduzir exatamente HEAD e o conjunto de registros; qualquer adição/remoção incompatível resulta UNKNOWN/INVALID e nenhum plano.

Bytes e digests não têm campo calculado implícito: intentDigest=H(intent,intent); confirmationEventDigest=H(event,evento); evidenceDigest=H(evidence,evidence); anchorSha256=H(anchor,anchor). As assinaturas permanecem envelopes separados; nenhum Hash é tratado como assinatura.

## 3. Comandos, evidência e interfaces

### Reserva

`ReserveIntent={protocol:"POSTA_SPOOL_KEY_CONTINUITY_RESERVE_V1",attemptId:Uuid,action:"bootstrap"|"advance",anchorSha256:Hash,expectedHead:HeadRef,sourceOperationDigest:Hash|null,sourceOperationId:Uuid|null,targetCheckpoint:Checkpoint,targetRegistrySha256:Hash|null,newMaterials:Array<Material>,authorizationNonce:Hash,issuedAt:Time,expiresAt:Time,originFence:Fence}`.

`protocol="POSTA_SPOOL_KEY_CONTINUITY_RESERVE_V1"`; `action=bootstrap|advance`; IDs de operação/tentativa são UUIDs. No avanço, `sourceOperationId` é o mesmo usado pelo builder de origem e `sourceOperationDigest`, `targetCheckpoint`, `targetRegistrySha256` e `newMaterials` vêm do resultado validado dele. Bootstrap observa a gênese de origem já fixada no anchor: `sourceOperationId=null`, `sourceOperationDigest=null`, `targetCheckpoint=initialCheckpoint`, `targetRegistrySha256=null`, `newMaterials=[]`; não finge uma nova reserva de materiais. A primeira reserva posterior introduz os materiais pelo caminho existente. `authorizationNonce`: `Hash`, consumido para sempre. Validade temporal conserva o máximo administrativo atual de 300 s.

`originFence={fenceDomainId,ownerInstanceId,scopeId,mode,predecessorScopeId}`: três `Id`; `mode=normal`; predecessor `null` na reserva. São vínculos de identidade, não prova de exclusão. O wrapper gera/deriva esses valores de sua sessão privada, não da requisição pública. `intentDigest=H(intent,ReserveIntent)` inclui tudo acima e não inclui desafio de transporte. O mesmo attemptId com qualquer byte de intenção diferente é conflito.

`planReserve(snapshot,intent,authorizationEvidence)` retorna plano ou recusa. O motor verifica assinatura administrativa e vínculos com anchor, prazo recebido como intervalo na evidência e derivação do plano da origem; nunca chama relógio ou rede. `authorizationEvidence` contém os bytes assinados e os documentos de reserva/registry necessários, não `authorized:true`. No adapter local, o intervalo é da fixture e é declarado simulado. Bootstrap só aceita `UNPROVISIONED`, avanço só `CURRENT` sem directive; CAS compara HeadRef completo. O plano grava intento/consumos/evento e a cabeça pendente antes de qualquer escrita simulada na origem/DO.

### Observação e reconciliação

`ObserveRequest={protocol:"POSTA_SPOOL_KEY_CONTINUITY_OBSERVE_V1",anchorSha256:Hash,challenge:Hash,attemptId:Uuid|null}`. Desafio novo. Observação pode consultar histórico expirado, sem chamar `planReserve` nem renovar autorização.

`classifyObservation(snapshot,request,sourceEvidence,witnessEvidence)` produz `view=UNPROVISIONED|PENDING|CURRENT_MATCH|TERMINAL|UNKNOWN`, HeadRef/checkpoint atuais quando verificáveis e `attemptStatus=ABSENT|PENDING|CONFIRMED|UNKNOWN`. Só retorna `ABSENT` após leitura completa e consistente do ledger simulado, não após timeout. `CONFIRMED` é inclusão histórica e pode coexistir com view TERMINAL ou UNKNOWN; nunca equivale a permissão atual. Essa classificação é interna. O protocolo abaixo é a especificação distinta da resposta autenticada candidata. O desafio não altera o intento estável.

### Resposta autenticada de continuidade e begin/finish (correção B1 wire)

Esta seção define somente o wire protocol do piloto e seu verificador; não declara endpoint implantado. A chave é **continuityKey**, distinta das chaves administrativa, auditor e witness. Não reutilizar envelope/assinatura do DO para assinar estado do ledger independente.

`ContinuityObservationPins={anchorSha256:Hash,authorityDomainId:Id,continuityIncarnationId:Id,continuityKeySha256:Hash}`. A composição deriva esses quatro valores do anchor pinado, com continuityKeySha256=anchor.trustKeys.continuityKeySha256; nenhuma requisição cliente pode escolhê-los. São dados para o verificador puro, não prova de custódia. Dados falsos são permitidos apenas em vetores isolados de codec declarados como tal.

O pedido é exatamente ObserveRequest da seção anterior. Wire request=`C(ObserveRequest)`, com no máximo 4096 bytes e profundidade 8. O response é exatamente:

```text
ContinuityObservationEnvelope = {
  payload: ContinuityObservationPayload,
  signature: Signature
}
ContinuityObservationPayload = {
  protocol: "POSTA_SPOOL_KEY_CONTINUITY_OBSERVATION_V1",
  request: "observe",
  authorityDomainId: Id,
  continuityIncarnationId: Id,
  anchorSha256: Hash,
  challenge: Hash,
  requestSha256: Hash,
  attemptId: Uuid | null,
  view: "UNPROVISIONED" | "PENDING" | "CURRENT_MATCH" | "TERMINAL" | "UNKNOWN",
  head: HeadRef | null,
  checkpoint: Checkpoint | null,
  attemptStatus: "ABSENT" | "PENDING" | "CONFIRMED" | "UNKNOWN",
  issuedAt: Time,
  expiresAt: Time
}
```

`requestSha256=H(observation-request,ObserveRequest)`, com prefixo literal `posta/spool-key-continuity/observation-request/v1\n`. Os bytes assinados são **prefixo literal `posta/spool-key-continuity/observation/ed25519/v1\n` + C(payload)**. Assinar Ed25519 puro, sem prehash extra e sem incluir signature nos bytes assinados. signature é base64url canônico de 64 bytes. Wire response=`C(envelope)`, UTF-8, ordenação lexicográfica definida e **um LF final**, até 4096 bytes/profundidade 8. Rejeitar BOM, trailing whitespace além desse LF, CRLF, ordem diferente, JSON duplicado, número em vez de U64 string, campo extra e prefixo/protocolo divergente. O parser verifica round-trip byte a byte, inclusive signature. SHA-256 do wire response é diagnóstico sem prefixo adicional; não substitui a assinatura.

Invariantes do payload:

- anchor/domain/incarnation iguais aos pins; challenge e attemptId iguais ao pedido; requestSha256 igual ao digest dos bytes canônicos do pedido completo. Com attemptId=null, attemptStatus deve ser UNKNOWN. Para attemptId não nulo, ABSENT/PENDING/CONFIRMED exigem ledger validado, portanto head/checkpoint não nulos.
- head e checkpoint são ambos nulos ou ambos não nulos. Somente view=UNKNOWN admite nulos; nesse caso attemptStatus=UNKNOWN. UNKNOWN com ambos presentes significa que o ledger foi validado mas a observação das origens foi insuficiente, e pode informar inclusão histórica confirmada. As demais views exigem ambos presentes; UNPROVISIONED exige head.revision="0". CURRENT_MATCH exige correspondência de origem/witness no classificador, não apenas ausência de pendência.
- issuedAt/expiresAt são Time estrito; `1 ≤ Date.parse(expiresAt)−Date.parse(issuedAt) ≤ 5000` ms. O assinante fixa esses campos ao produzir a observação, não os copia do pedido. Não existe campo cliente de TTL/expiração no wire request.

O assinante candidato executa captura e classificador dentro da mesma exclusão local, conserva sua posse até assinar e verifica o guard antes de devolver. Só assina o resultado capturado desse ciclo e os vínculos do pedido. Se não puder obter fonte/ledger, pode assinar UNKNOWN com os nulos definidos; se não puder provar posse da própria chave/pins, recusa sem resposta assinada. Assinar uma resposta não conserva a exclusão depois de devolvê-la. O prazo serve para rejeitar resposta atrasada, não é lease de mutação.

Interfaces propostas, sem callbacks/chaves privadas nos parâmetros públicos:

1. `beginContinuityObservation({pins,publicKey,attemptId,expectedHead,timeoutMs})`: pins é o tipo acima; publicKey é KeyObject público Ed25519 cujo SPKI DER tem hash continuityKeySha256; attemptId é Uuid|null; expectedHead é HeadRef|null; timeoutMs é inteiro 1..5000. Gerar challenge interno com 32 bytes aleatórios e iniciar deadline por `process.hrtime.bigint()+timeoutMs*1000000`. Capturar/copiar pins/expectedHead e pedido, guardá-los em WeakMap privado indexado por handle opaco congelado. Só request canônico fica acessível no handle. Não aceitar challenge/deadline/clock fornecidos pelo chamador, nem exportar estado da WeakMap. expectedHead=null permite descobrir a cabeça reportada por raiz já pinada; não inventa um piso contra rollback da própria raiz.
2. `finishContinuityObservation(handle,responseBytes,validityInterval)`: aceitar somente o handle original pendente, Buffer e Interval. **Consumir/remover o handle antes de validar os demais argumentos**, inclusive quando parsing/assinatura falharem. Capturar bytes e intervalo uma vez, validar wire/schema/invariantes, verificar continuidade key/pins, request inteiro e assinatura. Se expectedHead não for null, exigir igualdade exata de revision e digest com payload.head, não apenas ≥. Exigir `issuedAt ≤ lowerMs ≤ upperMs < expiresAt` e tempo monotônico atual estritamente menor que deadline; igualdade ao limite recusa. Intervalo é evidência simulada capturada pelo wrapper, não é autoridade de relógio criada pelo engine. Nunca recriar handle a partir do JSON, aceitar clone, reutilizar ou estender prazo.
3. Sucesso de finish retorna exatamente `{payload,responseSha256,signatureVerified:true,challengeMatched:true,monotonicDeadlineMet:true,clockIntervalContained:true,gates}`; payload é cópia congelada do payload validado, responseSha256 é SHA-256 dos bytes originais e gates são os oito falsos definidos neste adendo. UNKNOWN/TERMINAL/PENDING assinados e bem formados podem verificar criptograficamente; permanecem indisponíveis para mutação. Falha lança erro fixo `continuity observation unavailable`, sem retorno parcial nem fallback de verificação.

O codec/assinatura são funções puras propostas em `spool-key-continuity-contract.mjs`; begin/finish e emissão fixture ficam na composição candidata, sem I/O de serviço produtivo. A porta pública da composição não aceita publicKey/pins/intervalo arbitrários: deriva-os dos artefatos e relógio do harness. Os parâmetros acima são a interface interna de verificação, cuja saída continua com gates falsos. A futura fronteira operacional exige fonte real desses pins/relógio e continua fora desta story.

#### Vetor normativo de bytes/assinatura, somente codec

Chave de teste Ed25519 derivada de seed de 32 bytes zero; **não usar em qualquer implantação**. IDs e digests repetidos abaixo são artificiais: o vetor prova serialização/assinatura e não instalação, reconstrução de anchor ou estado CURRENT real. O SPKI público base64url é `MCowBQYDK2VwAyEAO2onvM62pC1io6jQKm8Nc2UyFXcd4kOmOsBIoYtZ2ik`; SHA-256 DER=`339e2ff917630507b6a423b5ce084e285d1fa65d93b3e27a6195d3bbebc9ae23`.

Pedido canônico abaixo, **acrescido de um byte LF final**:

```json
{"anchorSha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","attemptId":null,"challenge":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","protocol":"POSTA_SPOOL_KEY_CONTINUITY_OBSERVE_V1"}
```

Resposta canônica abaixo, **acrescida de um byte LF final**:

```json
{"payload":{"anchorSha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","attemptId":null,"attemptStatus":"UNKNOWN","authorityDomainId":"fixture-domain","challenge":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","checkpoint":{"digest":"dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd","version":"0"},"continuityIncarnationId":"fixture-continuity-1","expiresAt":"2026-12-03T00:00:05.000Z","head":{"digest":"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc","revision":"2"},"issuedAt":"2026-12-03T00:00:00.000Z","protocol":"POSTA_SPOOL_KEY_CONTINUITY_OBSERVATION_V1","request":"observe","requestSha256":"4f89168b5976c49385af970b47c8553c3d5423bc6a8b0fc178438370bba3a9aa","view":"CURRENT_MATCH"},"signature":"7eOQtxuunfmx1eNg2UL9vtvYK4cgSxL0_zAsd7d823wd9BbLJQGkgPV1kXlyuqsGHnNGY8GsgaTDz7lLDTk3Bg"}
```

Oráculos: requestSha256=`4f89168b5976c49385af970b47c8553c3d5423bc6a8b0fc178438370bba3a9aa`; SHA-256 dos bytes assinados=`cd1df2be91a41b9a6e60bba5b02742f34fa8283348e4846f063537d0051b3837`; resposta de **868 bytes**, responseSha256=`8ff3e86879cdb4f4ade0722536e3c8879232a45e7f23d54e69879c503cb7fe52`. Esses valores foram calculados localmente com Node crypto para o documento; nenhum begin/finish produtivo foi implementado ou testado.

Vetores negativos obrigatórios: remover LF, trocar ordem/CRLF, anexar propriedade, alterar challenge/attemptId/head/domain/incarnation ou protocolo sem reassinar, assinar com witnessKey, usar prefixo witness/audit, colocar assinatura DER ou base64 com padding, reapresentar resposta em handle de outro pedido, clone de handle e segundo finish. Nos testes com relógio controlado do harness: upperMs=expiresAt, lowerMs<issuedAt, tempo monotônico=deadline e TTL de 5001 ms recusam; intervalo interno e deadline ainda não atingido permitem somente verificação candidata. Se uma assinatura nova válida cobrir a alteração, ainda devem falhar vínculos de pins/request/expectedHead e invariantes estruturais pertinentes. O harness controla relógio/aleatoriedade para ensaio, sem acrescentar esses overrides à API pública normal.

### Confirmação

`ConfirmRequest={protocol:"POSTA_SPOOL_KEY_CONTINUITY_CONFIRM_V1",anchorSha256:Hash,attemptId:Uuid,intentDigest:Hash,expectedHead:HeadRef,evidenceDigest:Hash}`. `planConfirm(snapshot,request,evidence)` só conclui a tentativa pendente exata. `evidence` contém envelopes assinados do auditor e witness, seus bytes/hash, checkpoint observado, digest da operação/registry e binding de execução/reconciliação ao intento. A composição fixa constrói esses envelopes por leitura dos adapters; o chamador não entrega um booleano de sucesso. O engine verifica assinaturas/pins e documentos; prova apenas coerência com as raízes simuladas.

Bootstrap exige DO provisionado exatamente no initialCheckpoint. Avanço exige inclusão exata pelo inspector/reconciliador existente, índices e história completos e witness no checkpoint alvo. Head acima/abaixo do alvo, mesmo número com outro digest, cobertura parcial ou resposta ausente não confirma. Revisão não avança a partir de mero recibo. Guardar RESULT imutável com o schema completo da seção 2.3. Confirmar atualiza checkpoint/keys e encerra pendência; termina `CURRENT` se não houver directive, ou `REVOKED/RETIRED` se houver. Nesse último caso revoga todas as chaves resultantes e não abre uma janela intermediária CURRENT.

### Revogação/retirada

`RevokeIntent={protocol:"POSTA_SPOOL_KEY_CONTINUITY_REVOKE_V1",commandId:Uuid,anchorSha256:Hash,expectedHead:HeadRef,target:"REVOKED"|"RETIRED",reasonSha256:Hash,authorizationNonce:Hash,issuedAt:Time,expiresAt:Time,originFence:Fence}`. reasonSha256 não admite texto livre. `planRevoke(snapshot,intent,evidence)` verifica autorização administrativa e evidência de aquisição/exclusão local. originFence.mode=normal e predecessorScopeId=null para comandos novos. Neste V1 revoga/retira **todo o domínio**, sem revogação seletiva ou reativação. intentDigest=H(intent,RevokeIntent).

Em CURRENT/UNPROVISIONED, transição terminal direta após exclusão. Em PENDING, grava directive/evento/consumo por CAS, conserva intento/checkpoint/phase e impede novos comandos, exceto observação e confirmação dessa tentativa. A pendência só termina após evidência de resultado; se impossível, permanece bloqueada. Não existe `abort→CURRENT`, timeout que libere material, reset ou novo genesis. Latch já existente só aceita replay exato; outra intenção é conflito, inclusive tentativa de substituir o motivo/target. Revogação não desfaz efeito passado nem garante cancelar I/O já enviado.

### Formatos de evidência do piloto

Os nomes de tipos desta seção são normativos e case-sensitive. Todos os campos abaixo são obrigatórios; unions admitem somente as variantes indicadas.

- `Interval={lowerMs:integer,upperMs:integer}`: inteiros seguros não negativos, lower≤upper. É tempo simulado do harness, não relógio confiável produtivo.
- `Fence={fenceDomainId:Id,ownerInstanceId:Id,scopeId:Id,mode:"normal"|"recovery",predecessorScopeId:Id|null}`. normal exige predecessor=null; recovery exige predecessor igual ao scopeId do intento, owner/scope novos e mesmo fenceDomainId. Nenhum desses campos é prova de posse.
- `SourceRoot={protocol:"POSTA_SPOOL_KEY_ROOT_V1",authorityDomainId:Id,signerSha256:Hash,witnessPinsSha256:Hash,phase:"ACTIVE"}`. Domínio igual ao anchor; signerSha256 igual ao hash da registryPublicKeySpki e ao pin administrativo neste piloto. witnessPinsSha256 é SHA-256 dos bytes produzidos por `operationalSpoolKeyWitnessPinsBytes` sobre os IDs do anchor e signingKeySha256=trustKeys.witnessKeySha256; não é H(anchor,...).
- `ReservationOptions={table:TableAnchor,root:SourceRoot,globalHead:Checkpoint,operationId:Uuid,registryRecords:Array<B64>,materialFingerprints:Array<{purpose:Purpose,materialSha256:Hash}>}`. TableAnchor usa exatamente o parser existente, igual a anchor.sourceTable. registryRecords tem 1..4096 entradas na ordem de versão, decodificando bytes canônicos aceitos pelo parser de registry, sem reserializá-los com C; fingerprints tem 1..2 entradas na ordem do builder, sem duplicação.
- `ReservationArtifacts={reservationOptions:ReservationOptions,registryPublicKeySpki:Spki}`. Decodificar registros e chave pública somente em memória e acrescentar administrativePublicKey ao chamar o builder. Nenhum KeyObject, callback ou Buffer é serializado implicitamente. O registry final deve pertencer à installationId do anchor; o builder e o verificador de cadeia existentes decidem valores de materiais e cabeças, não um campo cliente de sucesso.
- `SourceAttribute` é exatamente `{S:string}` ou `{N:U64}`, sem outros tags/campos. `SourceRow` é um objeto cujas propriedades são atributos SourceAttribute e contém pk/sk do tipo S. O conjunto **exato** de nomes/valores de cada linha deve ser igual ao reconstruído por `inspectOperationalSpoolKeyIndex`, não apenas passar nesse formato estrutural. São proibidos atributos extras mesmo se o DynamoDB os aceitasse.
- `SourceHistory={initialGlobalHead:Checkpoint,currentGlobalHead:Checkpoint,items:Array<SourceRow>}`: initialGlobalHead=anchor.initialCheckpoint; 0..32768 rows ordenadas por `(pk.S,sk.S)` em bytes UTF-8 e sem chave duplicada. A captura deve conter todas as partições da autoridade simulada; o auditor reconstrói conjunto esperado e compara igualdade, incluindo ROOT/HEAD/OP/RECORD/MATERIAL/KEY. Número de rows ou amostra de Scan não substitui esse teste.
- `ConfirmationSourceArtifacts` é **somente** `{kind:"bootstrap",table:TableAnchor,root:SourceRoot,registryPublicKeySpki:Spki,history:SourceHistory}` **ou** `{kind:"advance",reservation:ReservationArtifacts,history:SourceHistory}`. Bootstrap exige history.currentGlobalHead=initialGlobalHead, versão 0 e conjunto exato ROOT+HEAD reconstruído pelo auditor. Avanço exige `reconcileOperationalSpoolKeyReservation(options,history)` com reservationObserved/historicalInclusion e índice integral válidos; history.currentGlobalHead deve igualar o targetCheckpoint para confirmar. O mesmo histórico, quando posterior ao alvo, serve apenas à consulta de inclusão histórica e nunca à confirmação tardia de um alvo já ultrapassado.

`AuthorizationEvidence={signature:Signature,administrativePublicKeySpki:Spki,validityInterval:Interval,sourceArtifacts:ReservationArtifacts|null}`. Assinar prefixo `posta/spool-key-continuity/authorize/v1\n` + C(intento). Para mutação nova exigir issuedAt≤lower e upper<expiresAt, e prazo issuedAt→expiresAt de 1..300000 ms. A chave corresponde ao pin. sourceArtifacts=null no bootstrap/revoke e ReservationArtifacts no avanço; todos os resultados derivados devem coincidir com o intento. Replay histórico verifica a assinatura e o intento original sem renovar prazo ou escrever os novos dados de observação.

`WitnessEvidence={request:WitnessRequest,responseBytes:B64,validityInterval:Interval}`. WitnessRequest tem exatamente `{protocol:"POSTA_SPOOL_KEY_WITNESS_V1",authorityDomainId:Id,objectId:Id,witnessId:Id,observerKeyId:Id,challenge:Hash,request:"observe"}`, com os IDs do anchor. responseBytes decodifica, sem alteração de ordem, o envelope canônico aceito por `parseOperationalSpoolKeyWitness`, até 4096 bytes: `{observation:{protocol,authorityDomainId,objectId,witnessId,observerKeyId,challenge,request,head:Checkpoint,issuedAt:Time,expiresAt:Time},signature:Signature}`. Os seis campos de identidade/protocolo/request e challenge devem corresponder ao pedido, e head ao alvo examinado. Assinatura usa o codec witness existente e a chave do pin witness. **Recibo administrativo não é variante aceita** aqui: reconhecimento histórico de recibo não satisfaz observação atual. O wrapper usa begin/finish originais e compara esses mesmos bytes; o registro serializado não recria um handle nem comprova o prazo monotônico por si só.

`AuditPayload={protocol:"POSTA_SPOOL_KEY_CONTINUITY_AUDIT_V1",anchorSha256:Hash,attemptId:Uuid,intentDigest:Hash,sourceCheckpoint:Checkpoint,sourceSnapshotSha256:Hash,sourceOperationDigest:Hash|null,witnessResponseSha256:Hash,executionFenceSha256:Hash}`. sourceSnapshotSha256=H(source,ConfirmationSourceArtifacts), domínio `posta/spool-key-continuity/source/v1\n`; sourceOperationDigest=null só no bootstrap e igual ao intento no avanço; sourceCheckpoint é history.currentGlobalHead. witnessResponseSha256=SHA-256 dos bytes decodificados originais da resposta witness, sem prefixo novo. executionFenceSha256=H(fence,Fence). Auditor assina `posta/spool-key-continuity/audit/v1\n` + C(AuditPayload), com a chave pública de auditor do snapshot, distinta do papel administrativo.

`ConfirmationEvidence={audit:{payload:AuditPayload,signature:Signature},witness:WitnessEvidence,sourceArtifacts:ConfirmationSourceArtifacts,executionFence:Fence}`. Todas as referências/digests/IDs precisam coincidir com os documentos capturados e com o intento; evidenceDigest=H(evidence,ConfirmationEvidence). Armazenar essa evidência completa no RESULT permite reconstruir o evento sem depender de um digest solto. Na revalidação histórica, as assinaturas e o intervalo registrado são verificáveis como evidência histórica; não alegam frescor hoje.

`RevokeEvidence={authorizationEvidence:AuthorizationEvidence,executionFence:Fence}`; evidenceDigest=H(evidence,RevokeEvidence). executionFence deve ser byte a byte igual a originFence do comando. Em ConfirmationEvidence normal também deve ser igual ao originFence da reserva; somente a confirmação por recuperação admite o vínculo predecessor/new-owner definido em Fence. A prova de posse **não** é um booleano serializado. A composição privada só chama planner/aplica plano dentro da exclusão e verifica guard antes/depois. No motor puro esses registros são dados, e todos os gates permanecem falsos.

Para consulta, `classifyObservation(snapshot,request,sourceEvidence,witnessEvidence)` recebe sourceEvidence como ConfirmationSourceArtifacts ou null e witnessEvidence como WitnessEvidence ou null. null representa indisponibilidade e impede CURRENT_MATCH, sem apagar a classificação histórica do ledger validado. Para CURRENT_MATCH, usar o intento da última confirmação e exigir cabeças de origem/witness iguais ao checkpoint atual; um domínio CURRENT pós-bootstrap usa a variante bootstrap. O auditor integral da fonte continua obrigatório. A observação não cria novo RESULT nem atualiza o intervalo da evidência histórica persistida.

Os codecs reaproveitados são fixados à base `9928e27`, com os hashes abaixo. Mudança desses arquivos exige nova revisão de compatibilidade; citar um nome de função não autoriza adotar silenciosamente um formato futuro.

| Fonte em `server/intake/` | SHA-256 |
| --- | --- |
| operational-spool-key-reservation.mjs | `f0cdc6e66d9a0040d6d8ca46da51e68225e8e3d61f9a5d87c79e5aa2665fc0ac` |
| operational-spool-key-reconciliation.mjs | `fa6eae6d484b50f00bc4e488843edc66b1a5ab536486eefeb7954f83dbe0c2d6` |
| operational-spool-key-index-audit.mjs | `e8c2d044ad8fafb09693e07003ee5a3188fa5630c11e02f63cede647dd995a67` |
| operational-spool-key-witness.mjs | `f0712c2b192d5017d44c7380302330bb67350ced47fb7bf8263a59e1253b0062` |
| operational-spool-key-registry.mjs | `d7a37fd03a7de74143b5bfb93a8e7eff93deba5098c03a762f898b94fe420a98` |
| freshness-table-anchor.mjs | `af0ebf434b86952eb934ca4675fa82320c99106302baf1d6b70f4b5b6e72170e` |

### Resultados e CAS

Planners de mutação retornam exatamente `{classification,plan,diagnostics,gates}`; `classification=PLAN|EXACT_REPLAY|CONFLICT|BLOCKED|INVALID|UNKNOWN`, com `plan=null` exceto PLAN. `diagnostics={code,operationId}`: code repete classification, operationId é attemptId/commandId validado ou null se indisponível; sem texto livre. `gates={authorityCurrent:false,materialUnique:false,materialWritePermitted:false,continuity:false,epochFresh:false,admission:false,ack:false,send:false}`. Exceções de parsing também são fechamento, nunca fallback de criação. `classifyObservation` retorna exatamente `{view,head,checkpoint,attemptId,attemptStatus,gates}`: enums já definidos, head=HeadRef|null, checkpoint=Checkpoint|null, attemptId=request.attemptId; attemptStatus=UNKNOWN quando nenhum intento foi solicitado. head/checkpoint só existem após validação integral do ledger, mesmo se a fonte indisponível fizer view=UNKNOWN. Nenhuma dessas saídas é uma capability.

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
| Regressão B1 por registro | Vetor canônico positivo para cada um dos nove namespaces; remover/adicionar/trocar tipo de cada campo; literal protocol incorreto; chave-sufixo divergente; AUTH órfão, MATERIAL/KEY sem par, EVENT de confirmação sem RESULT ou RESULT sem evento; confirmação sem evidência persistida | 1, 2, 6 |
| Regressão B1 sourceArtifacts | Vetores distintos bootstrap/advance; mistura de campos de variantes recusada; linhas fora da ordem ou com atributo extra; histórico truncado/duplicado; digest de bytes originais diferente de reserialização; recibo usado como WitnessEvidence recusado; hashes dos codecs revalidados | 1, 3, 4 |
| Regressão B1 wire continuity | Vetor canônico/assinatura de 868 bytes, prefixo/papel/anchor/challenge/requestHash divergentes, bytes não canônicos, handle clone/replay, prazo em ambos os limites e TTL >5 s; resposta assinada UNKNOWN não autoriza mutação | 1, 3, 4, 6 |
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

Este documento apresenta o **desenho local proposto revisado**; a correção B1 precisa de re-QA antes de alegar fechamento contratual. QA deve revisar schemas/bytes, replay expirado, atomicidade, latch de revogação e adoção pós-crash. PO deve validar formalmente a story e corrigir sua referência documental agora integrada, sem tomar este adendo como aceite funcional. A File List desta alteração contém somente este arquivo. Nenhum código produtivo, story concorrente ou recurso externo foi modificado; os testes acima são propostas, não execuções.
