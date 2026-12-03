# Projeção cruzada V1 → V2 — 02/12/2026

Story 1.2, ADR019, recorte funcional @data-engineer. [Hashes](main-checkpoint-v2-source-projection-20261202-hashes.json). API destinada ao carregador V3 e materializador administrativo; não concede autoridade nem admissão.

`server/intake/main-checkpoint-v2-source-projection.mjs` exporta:

```js
rebuildMainCheckpointV2SourceProjection({
  source, target, expectedSourceCommitment, expectedGenesisRoot,
})
verifyMainCheckpointV2MigrationCopy({
  source, target, expectedSourceCommitment, expectedGenesisRoot,
})
```

`source`/`target` seguem as opções dos verificadores existentes: DB, chave, installation/store/generation/epoch/policy, limites e fence síncrona. Ambas conexões devem estar em transação, ser distintas, pertencer à mesma instalação/store e a gerações diferentes. `expectedSourceCommitment` significa **sourceHead.snapshot V1**, não commitment do registro do journal. O dono deve autenticar fonte selada, bytes/SHA, inode/owner, chave anterior, head/journal, identidades e gênese por meios independentes. O helper não recebe paths e não substitui essas verificações.

A projeção executa o compromisso V1 sobre a fonte, confronta o snapshot esperado, valida o schema físico e compara todas as definições/metadata de aplicação com o destino. Só exclui estruturas internas V2 conhecidas e triggers de captura de nomes exatos, cujo código é conferido pela implementação atual. Dados de `schema_migrations`, tabelas sem PK, duplicatas e PK NULL continuam incluídos. Históricos não são excluídos por prefixo. Os dois journals mantêm a exclusão de dados definida pelo protocolo V1; schemas permanecem comparados e a autenticidade dos journals cabe ao dono.

Cada tabela da fonte é reconstruída como multiconjunto sob a **chave e identidade da geração destino**. Índices também são reconstruídos a partir das linhas da fonte, usando o catálogo efetivo; a raiz é composta com o schema V2 verificado do destino. Deve coincidir com expectedGenesisRoot. O retorno contém `sourceCommitment`, `sourceRebuildRoot`, `schemaHash`, `indexCatalogHash`, contagens e `authorityVerified:false`, `activationPermitted:false`.

`verifyMainCheckpointV2MigrationCopy` acrescenta reconstrução física independente do destino e auditoria de todas as árvores/índices persistidos via gateway. Exige que o destino ainda esteja na gênese e retorna `targetRebuildRoot`. Serve para qualificar a cópia **antes de operações**. Já o carregador normal usa somente a projeção da fonte para a gênese; verifica o destino mutável contra seu head atual autenticado. Portanto, alterações legítimas após a migração não são comparadas indevidamente com o estado antigo da fonte.

O recorte suporta cópia com schema de aplicação exatamente igual (teste com 0011). Não aplica automaticamente uma transformação 0010→0011 nem aceita diferenças de DDL como equivalentes. O materializador deve aplicar um plano aprovado e selado para qualquer transformação adicional. A fonte não sofre escrita, DDL ou configuração: o teste usa conexão readonly/query_only e confere SHA inalterado. No destino somente PRAGMAs da conexão privada são fixados pelo validador de captura, sem alteração de dados/DDL.

## Verificação funcional

- **23/23 PASS Node22.23.5**, container sem rede e memória limitada: 4 projeção, 5 codec, 8 gateway e 6 captura. `/tmp/posta-v2-projection-node22.log`.
- Fonte readonly selada, chaves/épocas diferentes, dados NULL/duplicados/bytes UTF-8 inválidos/NUL, schema0011 com ledger de migrations e SHA inalterado.
- Reabertura após atualização V2 legítima conserva sourceRebuildRoot de gênese; qualificação de cópia inicial rejeita destino que já avançou. Fonte/compromisso/cópia/schema divergentes e fence ausente são recusados.
- Complemento pedido pelo coordenador: UPDATE OLD/NEW e DELETE em **2.000 colunas**, com trusted_schema OFF, PASS. Substituição inofensiva da função hex em banco descartável continua recusada pelo SQLite dentro do trigger por ser UDF não innocuous; OFF permanece ativo. Não foi retomada a ação de QA interrompida.
- Lint e typecheck PASS. Lint observou uma warning em arquivo de materialização em edição paralela e seis infos anteriores, sem erro. Suíte ampla: **1877 testes, 1857 PASS, 20 skips, zero falhas**, em `/tmp/posta-v2-projection-full.log`. Os skips não constituem aceite das verificações omitidas.

Os módulos de captura e o kernel da multiprova não foram alterados neste recorte. A revisão independente de captura continua pendente. APIs foram encaminhadas diretamente a desenvolvimento e infraestrutura; integração do loader/materializador deve ser testada por seus responsáveis. Agenda produtiva e AC9 permanecem sem aceite.
