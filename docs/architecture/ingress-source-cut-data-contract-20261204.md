# Contrato de dados candidato — SourceCut e remoção da barreira

**Data:** 04/12/2026. **Owner:** @data-engineer. **Estado:** candidato para @architect, @po e @qa; Story [0.2](../stories/0.2.story.md) permanece Draft/NO-GO. Nenhuma migração ou operação externa foi executada. Deriva da [ADR-021](decisions/ADR-021-corte-autenticado-ingresso-replay.md), [ADR-009](decisions/ADR-009-ingresso-duravel-local.md), [ADR-010](decisions/ADR-010-implementacao-incremental-ingresso.md) e do [contrato de dados anterior](maintenance-spool-data-contract.md).

## Estado físico observado e fronteira da proposta

| Banco | Existe no código | Falta para SourceCut |
| --- | --- | --- |
| Spool ordenado | `intake_spool_intents` com `pending/applied/quarantine`, `intake_spool_conflicts`, `intake_candidate_receipt_order(sequence,intent_id)` append-only, `intake_recovery_barrier` com PK por `installation`, `posta_freshness_head/log`; o verificador operacional exige catálogo exato. **Não há `data_seq` persistido hoje.** | `data_seq` persistido e vinculado um a um ao conjunto completo de intents/recibos, tentativa durável, captura de high-water e identidades, cobertura, intento de remoção, tombstone, confirmação externa e ponteiro CAS por instalação. |
| Main | Migração 0008 define `intake_replay_applied(installation,intent_id,payload_digest,applied_at)` e `intake_replay_effects`; replay grava marcador e efeitos no mesmo commit. `posta_freshness_head/log` e checkpoint V2 protegem a cópia selecionada. | Checkpoint próprio de cobertura do cut, ligado ao conjunto ordenado de marcadores e ao head main confirmado. |

`intake_candidate_receipt_order.sequence` é o **high-water de recibos de aceite**, não o contador de todas as mutações. `posta_freshness_head.position` é a posição do journal para mutações. O `data_seq` proposto é um cursor durável de cada intent aceito, distinto do journal e explicitamente ligado ao recibo. O hash da cópia ou a existência de `intake_replay_applied` não provam origem, completude, autoridade externa ou contenção. O comparador `fixture-source-cut-coverage.mjs` não é issuer operacional. O esquema abaixo é **proposto**, não se encontra nos bancos atuais.

## Extensão spool candidata, versão física nova

Instalar somente por migração de geração revisada: o catálogo exato de `verifyOperationalReceiptOrderSchema` e o checkpoint spool V2 hoje rejeitam tabelas extras. Não adicionar objetos por fora, não elevar `intake_managed_schema` version 1 silenciosamente e não usar nome fora do prefixo `intake_` para contornar o verificador. Um novo verificador/checkpoint versionado deve cobrir catálogo, conteúdo, triggers e cópia/handover da geração antiga antes de qualquer cut. O DDL abaixo define **o candidato lógico de bytes SQL** para revisão; o hash do manifesto só será fixado após aprovação.

```sql
CREATE TABLE intake_cut_intents (
  cut_id TEXT PRIMARY KEY NOT NULL,
  intent_op_id TEXT NOT NULL UNIQUE,
  installation TEXT NOT NULL,
  tenant TEXT NOT NULL,
  store_id TEXT NOT NULL CHECK(store_id='spool'),
  generation TEXT NOT NULL,
  epoch_id TEXT NOT NULL,
  policy TEXT NOT NULL,
  boot_id TEXT NOT NULL,
  fence_scope_digest BLOB NOT NULL CHECK(length(fence_scope_digest)=32),
  barrier_delivery BLOB NOT NULL CHECK(length(barrier_delivery)=32),
  barrier_tag TEXT NOT NULL CHECK(barrier_tag='POSTA_INTERNAL_REPLAY_BARRIER_V1'),
  barrier_state TEXT NOT NULL CHECK(barrier_state IN ('UNCERTAIN','RECONCILING')),
  barrier_fence_generation TEXT NOT NULL,
  barrier_last_attempt TEXT NOT NULL,
  barrier_updated_at TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
CREATE TABLE intake_cut_current (
  installation TEXT PRIMARY KEY NOT NULL,
  tenant TEXT NOT NULL,
  cut_id TEXT NOT NULL REFERENCES intake_cut_intents(cut_id),
  version INTEGER NOT NULL CHECK(version>=1 AND version<=9007199254740991),
  phase INTEGER NOT NULL CHECK(phase BETWEEN 1 AND 6),
  updated_at TEXT NOT NULL
) STRICT;
CREATE TRIGGER intake_cut_current_insert BEFORE INSERT ON intake_cut_current
  WHEN NEW.phase!=1 OR NEW.version!=1 OR NOT EXISTS(
    SELECT 1 FROM intake_cut_intents i WHERE i.cut_id=NEW.cut_id
      AND i.installation=NEW.installation AND i.tenant=NEW.tenant)
  BEGIN SELECT RAISE(ABORT,'cut head invalid'); END;
CREATE TRIGGER intake_cut_current_advance BEFORE UPDATE ON intake_cut_current
  WHEN NEW.installation IS NOT OLD.installation OR NEW.tenant IS NOT OLD.tenant
    OR NEW.version!=OLD.version+1 OR NOT EXISTS(
      SELECT 1 FROM intake_cut_intents i WHERE i.cut_id=NEW.cut_id
        AND i.installation=NEW.installation AND i.tenant=NEW.tenant)
    OR NOT ((OLD.phase BETWEEN 1 AND 4 AND NEW.phase=OLD.phase+1 AND NEW.cut_id=OLD.cut_id)
      OR (OLD.phase=5 AND NEW.phase=6 AND NEW.cut_id=OLD.cut_id)
      OR (OLD.phase=6 AND NEW.phase=1 AND NEW.cut_id!=OLD.cut_id))
    OR (NEW.phase=2 AND NOT EXISTS(SELECT 1 FROM intake_cut_captures c WHERE c.cut_id=NEW.cut_id))
    OR (NEW.phase=3 AND NOT EXISTS(SELECT 1 FROM intake_cut_coverages c WHERE c.cut_id=NEW.cut_id))
    OR (NEW.phase=4 AND NOT EXISTS(SELECT 1 FROM intake_cut_removal_intents r WHERE r.cut_id=NEW.cut_id))
    OR (NEW.phase=5 AND NOT EXISTS(SELECT 1 FROM intake_cut_removal_results r WHERE r.cut_id=NEW.cut_id))
    OR (NEW.phase=6 AND NOT EXISTS(SELECT 1 FROM intake_cut_confirmations c WHERE c.cut_id=NEW.cut_id))
    OR (OLD.phase=6 AND NEW.phase=1 AND NOT EXISTS(
      SELECT 1 FROM intake_cut_confirmations c WHERE c.cut_id=OLD.cut_id))
  BEGIN SELECT RAISE(ABORT,'cut head invalid'); END;
CREATE TRIGGER intake_cut_current_no_delete BEFORE DELETE ON intake_cut_current
  BEGIN SELECT RAISE(ABORT,'cut head persistent'); END;
CREATE TABLE intake_cut_extension_schema (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  version INTEGER NOT NULL CHECK(version=1),
  ddl_sha256 BLOB NOT NULL CHECK(length(ddl_sha256)=32),
  created_at TEXT NOT NULL
) STRICT;
CREATE TABLE intake_cut_data_order (
  data_seq INTEGER PRIMARY KEY NOT NULL CHECK(data_seq>=1 AND data_seq<=9007199254740991),
  intent_id TEXT NOT NULL UNIQUE REFERENCES intake_spool_intents(id),
  receipt_sequence INTEGER NOT NULL UNIQUE REFERENCES intake_candidate_receipt_order(sequence)
) STRICT;
CREATE TRIGGER intake_cut_data_order_insert BEFORE INSERT ON intake_cut_data_order
  WHEN NEW.data_seq IS NOT (SELECT COALESCE(MAX(data_seq),0)+1 FROM intake_cut_data_order)
    OR NOT EXISTS(SELECT 1 FROM intake_candidate_receipt_order r
      WHERE r.sequence=NEW.receipt_sequence AND r.intent_id=NEW.intent_id)
  BEGIN SELECT RAISE(ABORT,'cut data order invalid'); END;
CREATE TRIGGER intake_cut_data_order_no_update BEFORE UPDATE ON intake_cut_data_order
  BEGIN SELECT RAISE(ABORT,'cut data order immutable'); END;
CREATE TRIGGER intake_cut_data_order_no_delete BEFORE DELETE ON intake_cut_data_order
  BEGIN SELECT RAISE(ABORT,'cut data order immutable'); END;
CREATE TABLE intake_cut_captures (
  cut_id TEXT PRIMARY KEY NOT NULL REFERENCES intake_cut_intents(cut_id),
  capture_op_id TEXT NOT NULL UNIQUE,
  receipt_highwater INTEGER NOT NULL CHECK(receipt_highwater>=0 AND receipt_highwater<=9007199254740991),
  receipt_order_digest BLOB NOT NULL CHECK(length(receipt_order_digest)=32),
  data_seq_highwater INTEGER NOT NULL CHECK(data_seq_highwater>=0 AND data_seq_highwater<=9007199254740991),
  data_order_digest BLOB NOT NULL CHECK(length(data_order_digest)=32),
  intent_count INTEGER NOT NULL CHECK(intent_count=data_seq_highwater AND intent_count=receipt_highwater),
  cut_digest BLOB NOT NULL CHECK(length(cut_digest)=32),
  main_physical_digest BLOB NOT NULL CHECK(length(main_physical_digest)=32),
  spool_physical_digest BLOB NOT NULL CHECK(length(spool_physical_digest)=32),
  main_head_position TEXT NOT NULL,
  main_head_commitment TEXT NOT NULL,
  spool_head_position TEXT NOT NULL,
  spool_head_commitment TEXT NOT NULL,
  captured_at TEXT NOT NULL
) STRICT;
CREATE TABLE intake_cut_coverages (
  cut_id TEXT PRIMARY KEY NOT NULL REFERENCES intake_cut_captures(cut_id),
  coverage_op_id TEXT NOT NULL UNIQUE,
  main_checkpoint_digest BLOB NOT NULL CHECK(length(main_checkpoint_digest)=32),
  source_coverage_digest BLOB NOT NULL CHECK(length(source_coverage_digest)=32),
  spool_authority_observation_digest BLOB NOT NULL CHECK(length(spool_authority_observation_digest)=32),
  witness_observation_digest BLOB NOT NULL CHECK(length(witness_observation_digest)=32),
  recorded_at TEXT NOT NULL
) STRICT;
CREATE TABLE intake_cut_removal_intents (
  cut_id TEXT PRIMARY KEY NOT NULL REFERENCES intake_cut_coverages(cut_id),
  removal_op_id TEXT NOT NULL UNIQUE,
  expected_spool_head_position TEXT NOT NULL,
  expected_spool_head_commitment TEXT NOT NULL,
  expected_barrier_delivery BLOB NOT NULL CHECK(length(expected_barrier_delivery)=32),
  main_checkpoint_digest BLOB NOT NULL CHECK(length(main_checkpoint_digest)=32),
  created_at TEXT NOT NULL,
  UNIQUE(cut_id,removal_op_id)
) STRICT;
CREATE TABLE intake_cut_removal_results (
  cut_id TEXT PRIMARY KEY NOT NULL,
  removal_op_id TEXT NOT NULL,
  barrier_delivery BLOB NOT NULL CHECK(length(barrier_delivery)=32),
  barrier_tag TEXT NOT NULL CHECK(barrier_tag='POSTA_INTERNAL_REPLAY_BARRIER_V1'),
  main_checkpoint_digest BLOB NOT NULL CHECK(length(main_checkpoint_digest)=32),
  deleted_count INTEGER NOT NULL CHECK(deleted_count=1),
  barrier_updated_count INTEGER NOT NULL CHECK(barrier_updated_count=1),
  local_committed_at TEXT NOT NULL,
  UNIQUE(cut_id,removal_op_id),
  FOREIGN KEY(cut_id,removal_op_id) REFERENCES intake_cut_removal_intents(cut_id,removal_op_id)
) STRICT;
CREATE TABLE intake_cut_confirmations (
  cut_id TEXT PRIMARY KEY NOT NULL,
  confirmation_op_id TEXT NOT NULL UNIQUE,
  removal_op_id TEXT NOT NULL,
  external_spool_head_position TEXT NOT NULL,
  external_spool_head_commitment TEXT NOT NULL,
  spool_authority_observation_digest BLOB NOT NULL CHECK(length(spool_authority_observation_digest)=32),
  witness_observation_digest BLOB NOT NULL CHECK(length(witness_observation_digest)=32),
  confirmed_at TEXT NOT NULL,
  FOREIGN KEY(cut_id,removal_op_id) REFERENCES intake_cut_removal_results(cut_id,removal_op_id)
) STRICT;
CREATE TRIGGER intake_cut_intents_no_update BEFORE UPDATE ON intake_cut_intents
  BEGIN SELECT RAISE(ABORT,'cut row immutable'); END;
CREATE TRIGGER intake_cut_intents_no_delete BEFORE DELETE ON intake_cut_intents
  BEGIN SELECT RAISE(ABORT,'cut row immutable'); END;
CREATE TRIGGER intake_cut_captures_no_update BEFORE UPDATE ON intake_cut_captures
  BEGIN SELECT RAISE(ABORT,'cut row immutable'); END;
CREATE TRIGGER intake_cut_captures_no_delete BEFORE DELETE ON intake_cut_captures
  BEGIN SELECT RAISE(ABORT,'cut row immutable'); END;
CREATE TRIGGER intake_cut_coverages_no_update BEFORE UPDATE ON intake_cut_coverages
  BEGIN SELECT RAISE(ABORT,'cut row immutable'); END;
CREATE TRIGGER intake_cut_coverages_no_delete BEFORE DELETE ON intake_cut_coverages
  BEGIN SELECT RAISE(ABORT,'cut row immutable'); END;
CREATE TRIGGER intake_cut_removal_intents_no_update BEFORE UPDATE ON intake_cut_removal_intents
  BEGIN SELECT RAISE(ABORT,'cut row immutable'); END;
CREATE TRIGGER intake_cut_removal_intents_no_delete BEFORE DELETE ON intake_cut_removal_intents
  BEGIN SELECT RAISE(ABORT,'cut row immutable'); END;
CREATE TRIGGER intake_cut_removal_results_no_update BEFORE UPDATE ON intake_cut_removal_results
  BEGIN SELECT RAISE(ABORT,'cut row immutable'); END;
CREATE TRIGGER intake_cut_removal_results_no_delete BEFORE DELETE ON intake_cut_removal_results
  BEGIN SELECT RAISE(ABORT,'cut row immutable'); END;
CREATE TRIGGER intake_cut_confirmations_no_update BEFORE UPDATE ON intake_cut_confirmations
  BEGIN SELECT RAISE(ABORT,'cut row immutable'); END;
CREATE TRIGGER intake_cut_confirmations_no_delete BEFORE DELETE ON intake_cut_confirmations
  BEGIN SELECT RAISE(ABORT,'cut row immutable'); END;
CREATE TRIGGER intake_cut_extension_schema_no_update BEFORE UPDATE ON intake_cut_extension_schema
  BEGIN SELECT RAISE(ABORT,'cut manifest immutable'); END;
CREATE TRIGGER intake_cut_extension_schema_no_delete BEFORE DELETE ON intake_cut_extension_schema
  BEGIN SELECT RAISE(ABORT,'cut manifest immutable'); END;
```

As tabelas de evidência são imutáveis; somente `intake_cut_current` muda por CAS. A migração instala as tabelas antes dos triggers para que as referências de fase sejam resolvidas. O verificador deve comparar o DDL exato, inclusive triggers, índices automáticos, `PRAGMA foreign_keys=ON`, ausência de `ATTACH`/TEMP e manifesto de versão. Qualquer objeto parcial, legado ou inesperado bloqueia; não se cria tabela automaticamente ao abrir uma cópia existente. Dados sensíveis não entram nesses campos; digests locais não são autoridade autônoma.

Fases de `intake_cut_current`: 1 `INTENT_UNCERTAIN`, 2 `CAPTURED_UNCERTAIN`, 3 `COVERED_UNCERTAIN`, 4 `REMOVE_INTENT_UNCERTAIN`, 5 `LOCAL_REMOVED_UNCERTAIN`, 6 `REMOVAL_CONFIRMED`. A PK é `installation`, igual à abrangência de `intake_recovery_barrier`; qualquer tenant diverso no spool da instalação bloqueia o piloto. **Não há transição 5→1.** A fase 5 é apenas commit local. A fase 5→6 exige `intake_cut_confirmations` durável, com operação de journal própria e observações autenticadas do head externo e witness ligadas ao `removal_op_id`. A fase 6 local tampouco basta: antes da eventual transição 6→1, o issuer reconcilia `confirmation_op_id` no journal/head externo/witness, revalida a exclusão global e atualiza o mesmo ponteiro por CAS; `version` não reinicia. O gatilho de inserção cobre apenas o primeiro cut. A verificação de presença da linha filha, digest e head precede cada avanço; fase isolada nunca concede ACK ou envio. `intake_cut_extension_schema` recebe um único hash do DDL aprovado na migração; o open compara hash e catálogo completos, nunca calcula um hash novo para aceitar o que encontrou.

`intake_cut_data_order` é novo e deve ser escrito no **mesmo commit de aceite** que cria `intake_spool_intents`, `intake_candidate_receipt_order` e seu journal. `data_seq` avança de 1 em 1 sem reutilização, `intent_id` e `receipt_sequence` são únicos e o trigger prova o par exato no recibo. O SourceCut verifica, sobre **todas** as linhas sem filtro inicial de tenant ou estado, `COUNT(intents)=COUNT(receipts)=COUNT(data_order)=MAX(receipt_sequence)=MAX(data_seq)`, início em 1, ausência de lacunas, anti-joins `intent↔receipt`, `intent↔data_order` e `receipt↔data_order` vazios nos dois sentidos, além da igualdade de `intent_id/receipt_sequence` em cada par. Só então verifica que todas pertencem à instalação/tenant piloto, à geração esperada e que não há quarentena ou conflito além da barreira exata. O digest canônico percorre **cada intent** em `data_seq` e inclui `data_seq`, `receipt_sequence`, IDs, escopo, geração, kind, digest imutável e identidade da linha de aceite com frames tipados; H_data e H_receipt ficam no cut. `MAX=COUNT` isolado ou digest de um prefixo filtrado não prova bijeção. Uma migração de spool preenchido não pode inventar `data_seq` a partir de `rowid`, horário ou ordem presumida: exige prova autenticada item a item da ordem e do conjunto herdados; se não existir, bloqueia o cut. O banco vazio também exige prova de continuidade externa.

## Extensão MAIN candidata em migração aditiva separada

**Revisão de 16/12.** O [ensaio em cópia sintética](../../tests/ingress-cut-receipt-catalogue.test.mjs) mostrou que a proposta original de usar 0019 conflita com o catálogo experimental de recibos de aprovação. Se os recibos forem adotados em 0019, avaliar o corte numa versão posterior. Exigir plano e validação próprios do catálogo de origem e destino, da captura, do journal e da reversão. A numeração depende da revisão da arquitetura. Nenhuma migração foi publicada. O teste usa os dois blocos literais abaixo com a quebra de linha final. Os hashes do [plano físico](ingress-source-cut-physical-plan-v1-candidate-20261204.md) excluem apenas essa quebra.

As migrações 0001–0018 e seus hashes são imutáveis. A migração própria do corte, ainda sem número aprovado, cria apenas o checkpoint abaixo e o inclui no catálogo, readset, captura de mudanças e journal V2 do main. Não alterar a migração 0008 nem reconstruir `intake_replay_applied` durante o cut. O checkpoint é **lógico**: FK cruzada para spool não existe e não deve ser simulada por `ATTACH`.

```sql
CREATE TABLE intake_cut_main_checkpoints (
  cut_id TEXT PRIMARY KEY NOT NULL,
  checkpoint_op_id TEXT NOT NULL UNIQUE,
  installation TEXT NOT NULL,
  tenant TEXT NOT NULL,
  generation TEXT NOT NULL,
  epoch_id TEXT NOT NULL,
  policy TEXT NOT NULL,
  receipt_highwater INTEGER NOT NULL CHECK(receipt_highwater>=0 AND receipt_highwater<=9007199254740991),
  receipt_order_digest BLOB NOT NULL CHECK(length(receipt_order_digest)=32),
  data_seq_highwater INTEGER NOT NULL CHECK(data_seq_highwater>=0 AND data_seq_highwater<=9007199254740991),
  data_order_digest BLOB NOT NULL CHECK(length(data_order_digest)=32),
  applied_order_digest BLOB NOT NULL CHECK(length(applied_order_digest)=32),
  cut_digest BLOB NOT NULL CHECK(length(cut_digest)=32),
  main_physical_digest BLOB NOT NULL CHECK(length(main_physical_digest)=32),
  main_head_before_position TEXT NOT NULL,
  main_head_before_commitment TEXT NOT NULL,
  marker_count INTEGER NOT NULL CHECK(marker_count=data_seq_highwater AND marker_count=receipt_highwater),
  created_at TEXT NOT NULL
) STRICT;
CREATE TRIGGER intake_cut_main_checkpoint_no_update BEFORE UPDATE ON intake_cut_main_checkpoints
  BEGIN SELECT RAISE(ABORT,'cut checkpoint immutable'); END;
CREATE TRIGGER intake_cut_main_checkpoint_no_delete BEFORE DELETE ON intake_cut_main_checkpoints
  BEGIN SELECT RAISE(ABORT,'cut checkpoint immutable'); END;
```

O `intake_replay_applied` existente continua a ser o marcador de efeito idempotente. Para cada linha da bijeção completa até H_data/H_receipt, o leitor privado confere exatamente `(installation,intent_id,payload_digest)` no main, os efeitos/identidade histórica e `state='applied'` no spool, sem aceitar lacunas, duplicatas, conflito ou quarentena. O piloto recusa qualquer linha de outro tenant/instalação no spool selecionado; assim `marker_count=H_data=H_receipt` só é válido após a prova global, sem converter contagem de escopo em contagem global. O `applied_order_digest` é calculado na ordem imutável de `data_seq` e o checkpoint é inserido em transação main própria com operação de journal distinta. `receipt_order_digest` e `data_order_digest` cobrem somente identidades/bytes imutáveis do aceite, não o `state` mutável. Hashes de ordem usam frames tipados e tamanho explícito, domínios versionados `posta/source-cut/receipt-order/v1` e `posta/source-cut/data-order/v1`; a serialização binária final requer vetor de referência e revisão @architect antes da migração. Não interpretar `rowid`, timestamp ou UUID como cursor. A leitura de `intake_replay_applied` usa sua PK `(installation,intent_id)`; a ordem causal vem de `intake_cut_data_order(data_seq)`. Um conjunto vazio ainda depende de cobertura causal externa.

## Ordem das transações e reconciliação

Todas as fases exigem o **mesmo lock global/fence efetivo** da ADR-021, admissões fechadas, chamadas em voo drenadas, root/GENV2 e heads externos válidos. Cada transação SQLite é curta e termina antes de qualquer `await` de autoridade; `PRAGMA synchronous=FULL`, WAL, foreign keys e identidade de diretório/DB/WAL/SHM são medidos e validados no host. Os digests físicos têm que incluir cadeia de diretórios, DB/WAL/SHM com presença ou ausência explícita, dev/ino/uid/gid/mode/nlink, boot, mount e seleção de processo/unit, extraídos de FDs pinados. `COMMIT` local não equivale a confirmação remota. Nenhuma operação recebe DB, SQL, lock ou proof do receiver.

| Fase | Commit local e CAS | Depois do commit | Crash/resposta perdida |
| --- | --- | --- | --- |
| T0 intento spool | Inserir `intake_cut_intents` e o único `intake_cut_current` da instalação em fase 1, com `intent_op_id` único; journal `source-cut-intent` no **mesmo commit spool**. Se já existir ponteiro fase 6, só trocar para novo `cut_id` após reconciliar a confirmação anterior externamente e fazer CAS fase 6→1 sob exclusão global. Exigir barreira exata e ausência de outro cut ativo da instalação. | Confirmar head spool externo. | Consultar `intent_op_id` no journal/local/autoridade; não criar outro cut nem repetir mutação cega. |
| T1 captura spool | Ler fonte real sob lock e snapshots separados, provar bijeção completa de **todas** as intents com recibos e `data_seq` persistido, H_data/H_receipt e digests; verificar identidades e heads. Inserir `intake_cut_captures`, avançar fase 1→2 por `UPDATE ... WHERE installation=? AND cut_id=? AND phase=1 AND version=?`; journal `source-cut-capture`. | Confirmar head spool externo e witness para `cut_digest`. | Reconciliar `capture_op_id` e heads; uma captura parcial não se transforma em novo corte. |
| T2 replay | Para cada intenção até H, efeito e `intake_replay_applied` no **mesmo commit main** já contratado; depois `state='applied'` no commit spool separado. Cada commit tem seu journal/head próprio. | Confirmar cada head aplicável antes de prosseguir; não marcar spool antes do main. | Se main confirmou e spool está pending, conferir marcador/digest main e concluir somente spool; se incerto, manter barreira. |
| T3 checkpoint main | Revalidar todos os H_data/H_receipt marcadores e efeitos sob o lock, inserir `intake_cut_main_checkpoints` com `checkpoint_op_id`, `marker_count=H_data=H_receipt` e digest da ordem aplicada, no commit main com journal `source-cut-main-checkpoint`. | Confirmar head main externo. | Consultar mesmo op ID/linha/head; não reexecutar efeitos. |
| T4 cobertura spool | Revalidar source/receipts/barreira, checkpoint main confirmado e provas externas de todos os ingressos aceitos; inserir `intake_cut_coverages`, fase 2→3 com CAS e journal `source-cut-coverage`. | Confirmar head spool e witness. | Sem prova de cobertura completa, não inserir; consulta por `coverage_op_id` em caso incerto. |
| T5 intento de remoção spool | Revalidar fase 3, todas as identidades, zero pendências/quarentenas/conflitos exceto a barreira exata e head remoto; inserir `intake_cut_removal_intents`, fase 3→4 com CAS e journal `source-cut-remove-intent`. | Confirmar intento externo antes de deletar. | Resposta perdida bloqueia T6 até reconciliar op/head. |
| T6 remoção spool | Na **mesma transação spool**, `DELETE FROM intake_spool_conflicts WHERE delivery=? AND detected_at='POSTA_INTERNAL_REPLAY_BARRIER_V1'` com `changes=1`; `UPDATE intake_recovery_barrier SET state='CHECKPOINTED',last_attempt=?,updated_at=? WHERE installation=? AND store_id='spool' AND store_generation=? AND policy=? AND state=? AND fence_generation=? AND last_attempt=? AND updated_at=?` com `changes=1`, usando os campos capturados em T0; inserir tombstone `intake_cut_removal_results`, fase 4→5 por CAS e journal `source-cut-remove`. | Confirmar head spool externo e witness. | Tombstone/fase 5 **locais** não bastam. Reconciliar `removal_op_id`, barreira, head local/remoto e witness; zero/múltiplas correspondências mantêm fechado. |
| T7 confirmação spool | Após reconciliar `removal_op_id`, head externo da remoção, witness, bijeção/heads/fontes e ausência da barreira sob a mesma exclusão, inserir `intake_cut_confirmations` vinculada ao resultado e avançar fase 5→6 por CAS em um commit spool com journal `source-cut-confirm`. | Confirmar o **novo** head externo de `confirmation_op_id` e witness antes de consumir a decisão ou iniciar T0 futuro. | Resposta perdida mantém `UNCERTAIN`; reconcilia a mesma operação/head, sem criar outra confirmação nem fazer fase 6→1. |

Cada fase usa `operation_id` distinto e único em `posta_freshness_log`; a allowlist de fases e o checkpoint versionado são mudanças explícitas, não aliases de `checkpoint` ou `replay-spool`. Um `UPDATE ... WHERE installation=? AND version=? AND phase=? AND cut_id=?` deve mudar exatamente uma linha; a transação inteira falha caso contrário. Antes e depois de `await`, antes do commit e ao consumir a decisão, revalidar lock/fence/identidade. A janela entre última verificação e commit exige exclusão real de escritores: callback cooperante/SQLite sozinho não a prova. A raiz só consome uma decisão positiva efêmera após T7 confirmado e nova revalidação sob o lock. Se journal local, commit, autoridade ou resposta divergirem, conservar `UNCERTAIN`; nunca deduzir sucesso da ausência da linha de barreira ou da fase 6 local.

## Migração, capacidade e decisões abertas

- **Spool:** preparar backup/restauração verificados e uma cópia de geração nova com catálogo/captura V3, transferência de todas as linhas/ordens/barreira/journal e handover autenticado. A nova escrita de aceite deve atribuir `data_seq` na mesma transação e o verificador deve provar a bijeção global. Um spool existente não pode ser inicializado como vazio, ganhar `data_seq` inferido nem receber DDL ad hoc. Validar WAL/SHM e inode/owner/modo antes/depois. Sem fonte/prova autenticada de migração, não instalar a extensão.
- **Main:** migração aditiva separada, checkpoint V2 atualizado e prova de restauração; não tocar nos checksums de 0001–0018. Se o SQL antigo não reconhecer tabela nova, bloquear o executor antigo pelo gate de release/fence antes da aplicação.
- **Orçamento:** H e bytes de scan, máximo de intentos/retidos, prazo de lock, crescimento de WAL e espaço mínimo devem vir de benchmark sintético com 15 mil contatos e da capacidade do host. Não escolher valor silencioso. Falha de limite é `UNCERTAIN`, nunca sucesso por prefixo parcial.
- **Retenção:** nenhuma exclusão automática de intents, captura, checkpoint, tombstone, marker ou prova antes de política de produto/privacidade e custódia aprovadas. `503` sem retry não entra em H; cobertura externa desconhecida bloqueia cutover.
- **Revisões necessárias:** @architect confirma perfil FD6/spool, transições e wire; @po valida Story 0.2 Ready e retenção; @qa define matriz de crash/restauração/ABA/corrida; segurança revisa material/privacidade; @devops prova host/authority. Este documento não autoriza issuer, 2xx, `DeleteMessage`, remoção de barreira, envio ou deploy.
