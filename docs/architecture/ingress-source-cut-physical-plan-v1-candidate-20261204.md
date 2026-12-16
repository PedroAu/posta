# Plano físico candidato v1 — SourceCut de ingresso

**Estado:** proposta @data-engineer para a [Story 0.2](../stories/0.2.story.md), ainda `Draft/NO-GO`. Base local `ed2e90e`; nenhuma migration foi instalada, nenhum issuer/ACK/`DeleteMessage`/remoção operacional/envio foi executado. Este plano detalha a [ADR-021](decisions/ADR-021-corte-autenticado-ingresso-replay.md) e o [contrato de dados SourceCut](ingress-source-cut-data-contract-20261204.md); não decide o perfil FD6, custódia, retenção, fonte de cobertura externa ou autoridade do corte.

## Pin da fonte e diferença física

| Fonte local consultada | SHA-256 dos bytes em `ed2e90e` | Fato para o plano |
| --- | --- | --- |
| `server/intake/spool-schema.mjs` | `da6206c5c5e0c69bffe24a610babe6030e68e4a3d45d0af46dfc62b7bb4b2563` | `intake_managed_schema` versão 1; intents, conflitos e chaves guardadas. |
| `server/intake/operational-receipt-order-verify.mjs` | `ba8fc22c804cc9ac2c3852d78af71673d3e7db65398f9af256bc258b72b43b5b` | Recibos `sequence,intent_id` e comparação exata do catálogo; objeto `intake_` extra é incompatível. |
| `server/intake/spool-checkpoint.mjs` | `0fabd96574a430f29933c35f774c82da0353cb611f5d2159d4344eca5d9d66e4` | Checkpoint ordenado operacional protocolo `OPERATIONAL_ORDERED_SPOOL_CHECKPOINT_V2`, versão 4, sem `data_seq`. |
| `server/intake/operational-closed-intake-handoff.mjs` | `9e9807c24532054893575f385871d0fa3aadfc2caabe32bb86158f7c05668043` | Digest de recibos do handoff fechado usa domínio próprio; não é prova de SourceCut. |
| `server/intake/journal-schema.mjs` | `d74f8caf5074442f26b7a387658058c6b27ecd0e578acdb3b0fe93abbd071666` | `posta_freshness_head/log` têm operação única e posição; posição do journal não é cursor de aceite. |
| `server/consent-ledger.mjs` | `78351e659a4148fab8d65b289756507662c29cea224ee93c93e218e46f101f5d` | `intake_replay_applied(installation,intent_id,payload_digest,applied_at)` é marcador main, não prova externa. |
| `server/migrations/0018-campaign-revision-identity.mjs` | `a2edb3389c2aeca4c609d3b87fe1e8045906e9dce3e24db080ca20167286fc34` | Última migration main existente; 0019 deverá ser aditiva e selada em plano novo. |

Estes hashes identificam arquivos locais do recorte, **não** um manifesto de release aprovado. O verificador atual aceita opcionalmente barreira e journal em certos estados; o corte futuro exige ambos, autenticados para a mesma geração. `intake_candidate_receipt_order.sequence` mede aceites, `posta_freshness_head.position` mede mutações e o `data_seq` proposto ainda não existe. Nenhuma dessas contagens, isolada, demonstra cobertura causal ou ausência de pedidos que receberam `503`.

## DDL candidata e instalação de geração nova

O primeiro bloco `sql` do contrato SourceCut contém a extensão spool: **9.312 bytes UTF-8, SHA-256 `2e68c68011b74eecdce3bc968bb3c3dccec25e2e5eb088d126c203a97efe423d`**. Aplicado somente a SQLite `:memory:` descartável após `initializeManagedSpoolSchema` e `initializeCandidateReceiptOrder`, criou 29 objetos `intake_cut_*` e `PRAGMA foreign_key_check` vazio. O segundo bloco `sql` contém a extensão main 0019 candidata: **1.373 bytes, SHA-256 `3911da0285bda5996097c317563298273bee376b5608cf782e0ef906169d1898`**, três objetos em SQLite `:memory:`. Isso prova sintaxe/ordem local dos objetos, não segurança da migração, forma final do catálogo, capacidade ou compatibilidade operacional.

### Invariantes que o novo verificador deverá provar

| Invariante | Verificação candidata sobre snapshot estável |
| --- | --- |
| Catálogo e identidade | `sqlite_schema` e DDL hash iguais ao manifesto aprovado; `PRAGMA foreign_keys=ON`, `foreign_key_check` vazio, arquivo/inode, WAL/SHM, versão e geração pinados. O verificador antigo recusa o catálogo novo. |
| Bijeção global | Contar todas as linhas de intents/recibos/`data_order`, exigir `COUNT=MAX(receipt_sequence)=MAX(data_seq)` e início em 1, verificar ambos os sentidos dos três anti-joins e o par exato `(receipt_sequence,intent_id)`; só depois testar o escopo piloto. |
| Ordem e aceite | `data_seq` inteiro positivo, único e sem reutilização, gravado no commit de aceite com intent, recibo e journal. `H_receipt`/`H_data` calculados de todas as linhas tipadas em ordem; contexto e digest pinados ao cut. |
| High-water e replay | Captura H_receipt/H_data e contagens no mesmo snapshot; main checkpoint e `intake_replay_applied` cobrem cada `data_seq` até H com digest idêntico e efeito confirmado; spool marca `applied` sem lacuna. Divergência de head/journal ou estado bloqueia. |
| CAS e fases | Uma linha corrente por `installation`; `UPDATE WHERE installation,cut_id,phase,version` afeta exatamente uma linha sob lock/fence, fase só avança com filho imutável, operação de journal exclusiva e heads externos reconciliados. |
| Tombstone e resposta perdida | Intenção, resultado e confirmação de remoção têm IDs distintos ligados ao mesmo cut/barreira. Fase 5 não prova confirmação externa; fase 6 local não autoriza novo cut sem reconciliar `confirmation_op_id` em head/witness. Incógnita mantém `UNCERTAIN`. |
| Restauração | Um pin independente da dupla main/spool recusa head, geração ou digest antigos após restauração/ABA. Backup restaurado só participa de novo handover autenticado. |

`COUNT=MAX` é apenas uma condição necessária; as leituras globais, joins bidirecionais e autoridade histórica são indispensáveis. Estes invariantes são critérios para implementação/verificação futura, **não** resultados obtidos pelo smoke de DDL.

1. **Fonte antiga, antes de mutar:** fechar ingresso e início de transmissão sob lock/fence externo, confirmar ausência de trabalho em voo ou conservar `UNKNOWN`; pin de diretórios/DB/WAL/SHM, catálogo exato, checkpoint V2 versão 4, journal/head e autoridade de spool/main; backup versionado restaurado. O verificador antigo só lê a fonte antiga. Divergência bloqueia.
2. **Candidato spool em inode novo:** copiar a fonte contida e suas linhas tipadas sem alterar a origem. Instalar a extensão da DDL **somente** por migração de geração assinada, com novo verificador de catálogo exato, manifesto/DDL hash, checkpoint e journal versionados. O novo verificador deve aceitar a extensão inteira ou recusar, nunca aceitar prefixo parcial. `verifyManagedSpoolSchema` e `verifyOperationalReceiptOrderSchema` antigos devem continuar recusando o novo catálogo; não abrir a geração nova com código antigo.
3. **Ordem herdada:** escrever `intake_cut_data_order` no mesmo commit que intent, recibo e journal para cada aceite novo. Para spool preenchido, só atribuir `data_seq` se a autoridade histórica, o head/journal, a ordem completa de `intake_candidate_receipt_order` e a bijeção com intents forem autenticados item a item. Se faltar essa prova, não inferir ordem por `rowid`, timestamp, UUID ou `MAX=COUNT`; manter o candidato fechado. A origem vazia também precisa de prova externa de continuidade.
4. **Handover:** conservar fonte e journal antigos selados como histórico; a nova linhagem vincula os heads/identidades antigos **realmente observados** ao novo catálogo e checkpoint em operação administrativa própria. Não copiar um head antigo como se autenticase o catálogo novo, não inventar predecessor ou reescrever log. Resposta perdida reconcilia o mesmo `operation_id` antes de novo efeito. A forma do recibo de handover e a autoridade/witness são decisões @architect/@devops ainda pendentes.
5. **MAIN em versão separada, revisão de 16/12.** A numeração original 0019 conflita com os recibos experimentais. Após definir a ordem com a arquitetura, preparar o segundo bloco em migração aditiva própria, com checksum versionado e atualização explícita do catálogo, readsets, captura de mudança e checkpoint V2. Preservar bytes/checksums 0001–0018 e o marcador `intake_replay_applied` existente. Nenhum `ATTACH` ou FK entre bancos. O executor antigo deve recusar o catálogo de corte até publicação de release e plano novos.
6. **Seleção e rollback:** não selecionar o candidato por sucesso de DDL ou hash. Antes da seleção, um candidato falho permanece para reconciliação/inspeção privada; cleanup e retenção são decisões separadas. Depois de qualquer seleção confirmada, usar recuperação forward, nunca voltar automaticamente ao spool antigo. A execução de P2/host exige pacote, provas e autorização próprios.

O plano físico candidato recebe identificador `POSTA_SOURCE_CUT_PHYSICAL_PLAN_V1_CANDIDATE`; o selo futuro deve ligar bytes de DDL, migrations, compilador, verificador, checkpoint, wire, testes, source/dest catalog, material de chave e recibo de handover. Os dois SHA acima não substituem tal selo. Um arquivo de fonte, DDL, política ou vetor alterado exige **nova versão**, não recálculo oportunista do hash para aceitar uma origem divergente.

## Wire binário candidato para os três digests de ordem

Os [vetores falsos](../qa/source-cut-physical-wire-v1-vectors-candidate-20261204.json) têm SHA-256 do próprio JSON `df6b6877ed28465d1d26c9b1e543193fe8c7a6ecd6e659cc81cb829f2c8cacdb`. O algoritmo proposto é `SHA-256` do fluxo abaixo; não é HMAC, assinatura, autoridade ou prova de aceite. Para cada `F(tag, bytes)`, gravar **1 byte de tag**, **4 bytes de comprimento unsigned big-endian** e os bytes, sem separador. `TEXT` usa bytes UTF-8 originais lidos como `typeof='text', CAST(... AS BLOB)`, sem NUL/BOM/UTF-8 inválido; `BLOB` usa bytes crus; `INTEGER` exige storage class integer e decimal ASCII canônico `0|[1-9][0-9]*`, seguro até `9007199254740991`. Valor inesperado, NULL, REAL, overflow, duplicata ou comprimento excedido recusa. A representação é candidata e requer pin/revisão antes de qualquer migração.

Os três vetores lado a lado não representam uma observação simultânea: `H_receipt` e `H_data` são capturados no corte T1, enquanto `H_applied` só pode ser calculado após o replay e o checkpoint main T3. O futuro perfil FD6 deve vincular os digests **por fase** à mesma identidade de tentativa, sem exigir `H_applied` no `begin` T0/T1 ou aceitar um valor antecipado fornecido pelo chamador.

Cada digest começa com `F(7, domínio ASCII)`; depois seis `F(8, contexto ASCII)` na ordem **`storeId, installation, tenant, generation, epoch, policy`**, com `storeId='spool'`; depois `F(4, nome da tabela lógica ASCII)`. Cada linha, ordenada pelo inteiro persistido, começa com `F(5, vazio)`, seguida das células na ordem fixa abaixo. Termina com `F(6, número de linhas em decimal ASCII canônico)`. Tags das células: `F(1, TEXT)`, `F(2, BLOB)`, `F(3, INTEGER decimal ASCII)`.

| Digest | Domínio/tabela lógica | Células por linha na ordem fixa |
| --- | --- | --- |
| `H_receipt` | `posta/source-cut/receipt-order/v1` / `receipt-order` | `receipt_sequence` INTEGER, `intent_id` TEXT. Ler `intake_candidate_receipt_order` por `sequence` e exigir 1..H sem lacuna. |
| `H_data` | `posta/source-cut/data-order/v1` / `data-order` | `data_seq` INTEGER, `receipt_sequence` INTEGER, `intent_id`, `installation`, `tenant`, `generation`, `kind`, `policy` TEXT, `delivery`, `digest` BLOB, `key_id`, `epoch_id` TEXT. Ler join `intake_cut_data_order`/intent/recibo por `data_seq` e exigir bijeção global/escopo. `delivery` e `digest` são 32 bytes HMAC na origem atual, validados antes do hash. |
| `H_applied` | `posta/source-cut/applied-order/v1` / `applied-order` | `data_seq` INTEGER, `intent_id` TEXT e `payload_digest` BLOB do marcador main. Ler pela ordem `data_seq`, exigir PK `(installation,intent_id)`, digest igual ao intent e efeito main confirmado; `applied_at` e `state` mutáveis são verificados no checkpoint/journal, não usados como identidade desse digest. |

O contexto é pinado pelo corte e cada campo de escopo por linha deve corresponder a ele. Os três digests são diferentes mesmo com zero linhas por separação de domínio. O vetor de uma linha usa somente `example` sintético: `inst-a`, `tenant-a`, `gen-1`, `epoch-1`, `policy-1`, `intent_id=00000000-0000-4000-8000-000000000001`, `delivery=00×32`, `digest=11×32`. Resultados de referência: `H_receipt=4c9330d955c67faa5507726d06341868d88d6e2575101a368b5b9a5a09c3b2c6` (183 bytes), `H_data=75d3d1646ef35ff2ec3519eeb81cd5cc6e07fd2fe30c1181e8823b0ab09fb29c` (342 bytes), `H_applied=d087fbf590ef6f94f846046d6ee8ecc89a95fb2154cc5d9d68d414574ee05b0e` (220 bytes). Python gerou os seis vetores vazio/uma linha e uma reconstrução independente em Node conferiu byte length, wire hex e SHA-256 **6/6**. Valores reais, source coverage e revogação não foram testados.

## Vetores relacionais e de reconciliação ainda exigidos

| Vetor sintético | Resultado físico exigido; prova que falta |
| --- | --- |
| V0: zero intents/recibos/data order | `H=0` e digests de vazio diferentes, mas cut só pode avançar com prova externa de continuidade e barreira exata. Sem essa prova, `UNKNOWN`; não declarar spool drenado. |
| V1: um aceite confirmado | `intent`, `receipt_sequence=1`, `data_seq=1` e journal no **mesmo commit**; nenhum 2xx antes da confirmação. Injetar falha em cada insert/fsync e conferir rollback integral ou resultado `UNKNOWN` se commit incerto. |
| V2: dois aceites/duplicata | `sequence`/`data_seq` 1,2 sem lacuna; duplicata do mesmo delivery não gera terceiro item. Item 2 de outro tenant, FK órfã, digest ou ordem divergente bloqueiam o cut global. |
| V3: CAS e corrida | Dois `cut_id` disputam `intake_cut_current(installation)`; só um `UPDATE WHERE installation,cut_id,phase,version` altera uma linha. Perdedor e lock revogado permanecem fechados. Fases 1→2→3→4→5→6 exigem filhos/digests correspondentes. |
| V4: commit main seguido de perda antes do spool | `intake_replay_applied` e efeito no mesmo commit main; spool segue pending. Reabrir por processo novo, consultar o mesmo `intent_id`/digest/head e só então marcar applied no spool, sem repetir efeito main. |
| V5: resposta perdida em remoção | `intake_cut_removal_results` e fase 5 podem existir com `removal_op_id` enquanto confirmação externa é desconhecida. Não refazer DELETE nem avançar 5→6 por presença local; reconciliar journal/head/witness pelo mesmo ID. |
| V6: resposta perdida em confirmação | Fase 6 e `intake_cut_confirmations` locais podem existir sem head externo do `confirmation_op_id`. Não iniciar novo cut 6→1, não abrir worker, não emitir ACK; observar mesma operação sob lock/fence renovado. |
| V7: restauração/ABA | Restaurar separadamente spool, main e witness simulados para head antigo, inclusive rollback conjunto de arquivos locais. Pin independente fora do conjunto restaurado recusa, sem reescrever histórico ou repetir publicação. |

Para tornar a oracle determinística, V1 começa com `H_receipt=H_data=0` e `journal.position=p`: após commit de aceite, ambos os H são `1`, o journal tem a operação de aceite em `p+1`, e o digest é o vetor `one` correspondente. V2 começa desse estado e termina em H=`2`; reenviar o mesmo delivery mantém H=`2`, sem novo `data_seq`, recibo ou operação de aceite. V3 parte de `phase=1,version=1`: somente um competidor obtém `phase=2,version=2`; o outro obtém zero linhas e nenhum journal de captura. Em V4, o commit main cria exatamente um marcador para `intent_id` e seu efeito, com spool ainda `pending`; após reconciliação, o mesmo marcador e efeito permanecem únicos e o spool passa a `applied` em operação distinta. Em V5/V6, `removal_op_id` e `confirmation_op_id` são distintos e estáveis; o ensaio da resposta perdida pesquisa exatamente esses IDs, sem substituí-los por um novo. `p` representa head autenticado de fixture, nunca uma posição inferida da contagem de intents.

Os vetores V0–V7 são **especificações**, não resultados de testes de issuer. O SQL candidato apenas passou smoke de criação em SQLite descartável. Para `Ready` faltam verificador novo, compilador e manifesto selados, plano de migração preenchida/handover, wire de `cut_digest` e recibos externos, limites de memória/lock/retenção medidos, oráculos executáveis/QA, perfil FD6 e autoridade/witness, política de produto e prova causal de ingressos, incluindo `503` sem retry. Mesmo um teste local positivo não prova contenção host/systemd/AWS, backup restaurável, permissão de ACK, `DeleteMessage` ou envio.

### File List

- `docs/architecture/ingress-source-cut-physical-plan-v1-candidate-20261204.md`
- `docs/qa/source-cut-physical-wire-v1-vectors-candidate-20261204.json`
- `docs/stories/0.2.story.md`
