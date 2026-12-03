# Plano de projeção V1→V2 com schema0013 — 02/12/2026

Recorte de implementação do @data-engineer para ADR019 «Momento do backfill e transição de schema». **Não concede autoridade ou ativação**, sujeito a integração do materializer/loader e QA independente.

## APIs versionadas

Novo módulo `server/intake/main-checkpoint-v2-migration-plan.mjs`; o projetor strict-schema anterior permanece intacto.

- `describeMainCheckpointV2MigrationPlan({sourceSchemaVersion, now})`: fonte0010/0011/0012, destino0013. Plano versão2 com protocolo `POSTA_MAIN_MIGRATION_PLAN_V2`, timestamp determinístico, migrations aplicáveis, digests de bytes das migrations/auditor/backfill/schema compacto, digest das constantes SQL e `planSha256`. Os digests de fonte são conferidos contra arquivos reais por teste; a seleção operacional também deve prender os bytes do release executado. Tipos, campos extras e digest divergente são recusados; ordenação de chaves JSON não altera o contrato.
- `applyMainCheckpointV2MigrationPlan(db, plan, {assertFence})`: somente cópia contida já em transação. Valida o schema predecessor suportado numa referência isolada, reproduz as migrações aplicáveis e backfill, e compara schema e todas as linhas da cópia real à referência. Escreve sob savepoint; falha desfaz DDL, dados derivados e ledger de migrações. Não seleciona banco ou concede autoridade.
- `rebuildMainCheckpointV2PlannedSourceProjection({source,target,expectedSourceCommitment,expectedGenesisRoot,plan})`: autentica o compromisso V1 original, reconstrói a fonte readonly em banco independente, aplica o plano exato, verifica preservação de todas as linhas antigas e produz a raiz V2 sob identidade/chave destino. Essa raiz deve ser a gênese selada. Compara schema destino atual, sem exigir que o conteúdo atual ainda esteja na gênese; a autenticação do head atual é responsabilidade do loader existente.
- `verifyMainCheckpointV2PlannedMigrationCopy(args)`: além da projeção independente, exige cópia ainda na gênese, reconstrói seus dados físicos e abre o gateway para auditoria dos nós persistidos.

Evidência retornada: versão2, protocolo `POSTA_MAIN_MIGRATION_REBUILD_EVIDENCE_V2`, planSha256, sourceCommitment, sourceRebuildRoot, schemaHash, indexCatalogHash, authorityVerified:false, activationPermitted:false. A qualificação da cópia acrescenta targetRebuildRoot. Parsers de selo/vínculo/materializer precisam selecionar explicitamente esta versão; nenhum contrato V1 é reinterpretado.

## Preservação e transformação exata

A referência cria tabelas antes de carregar células e instala triggers/índices/views depois. Usa `typeof` e bytes SQLite, parâmetros BLOB, CAST explícito para TEXT e BigInt para INTEGER. Não usa rowid como identidade nem elimina duplicatas; compara multiconjuntos de imagens canônicas antes/depois. UTF8 inválido, NUL, NULL e PKNULL permanecem verificáveis. A referência desliga FKs apenas durante a cópia isolada para preservar a ordem histórica de inserção; não muda o pragma da fonte ou do banco operacional. REAL permanece recusado pelo compromisso V1.

O schema é derivado das migrations concretas: substituições dos dois triggers0011/0012, tabelas/views/índices e inicialização de contadores são executadas exatamente. Não há lista genérica que autorize diferenças por prefixo. `schema_migrations` preserva todas as linhas antigas e admite somente os registros exatos acrescentados pelo plano, com checksum e timestamp definidos. Todo outro dado antigo deve permanecer idêntico. O journal é copiado separadamente após validar o schema de negócio; seus bytes não são interpretados como autoridade ou nova gênese.

O backfill usa o auditor legado independente sobre a cópia reconstruída, criando apenas projeção compacta e sidecar aprovados. Os campos de raiz ficam NULL e nenhum pointer de validação ativa é fabricado. A primeira validação operacional continua dependente de páginas e CAS reais. Contadores são inicializados/reconstruídos e auditados antes da gênese. Fonte original e seu compromisso V1 permanecem intactos.

## Sequência para infraestrutura

1. Autenticar/pinar fonte V1, journal/head, bytes e identidade, sob contenção; copiar para novo inode.
2. Criar/pinar planoV2 e executar `applyMainCheckpointV2MigrationPlan` na cópia, antes da gênese e assinatura do handover.
3. Construir checkpoint da cópia com `prepareMainCheckpointV2Migration`: seu sourceOnCopy usa a identidade antiga, mas o compromisso desse estado intermediário é recalculado **após** o plano. Isso não substitui o compromisso V1 original guardado separadamente.
4. Assinar/vincular gênese resultante e conferir `verifyMainCheckpointV2PlannedMigrationCopy` com o compromisso original da fonte, plano pinado e gênese esperada.
5. Reabertura usa a variante PlannedSourceProjection para fonte→gênese, e verificação existente do gateway/head corrente para o estado operacional.

## Verificação e limites

**11/11 Node22.23.5 PASS**, container sem rede: cinco testes novos do plano, quatro do projetor V1 preservado e dois do backfill offline. Inclui fontes0010/11/12, journal real, PKNULL, linhas duplicadas idênticas, UTF8 inválido/NUL, fonte readonly sem alteração de bytes, aprovação compacta positiva, reabertura após commit legítimo, cópia divergente e rollback após DDL0013 efetivamente instalado na cópia. Log `/tmp/posta-migration-plan-v2-final.log`.

Lint e typecheck PASS; lint contém aviso de arquivo concorrente fora deste recorte. Gate geral deve ser repetido na integração final; o npm test anterior ao recorte teve1928 total/1895 PASS/33 skips/0 falhas. Não foi executado benchmark15k do plano, ensaio de materializer/loader com selo versão2, nem otimização de deltas. Não houve AWS, envio ou repetição do exercício QA interrompido.
