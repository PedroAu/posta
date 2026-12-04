# Story 1.1.2 — mapa candidato da fixture V0 para MAIN 0018

**Estado:** inventário e proposta para revisão @architect/@po; Story `Draft`. Nenhum conversor, plano selado, protocolo administrativo ou autorização operacional foi implementado. Este trabalho usou apenas `tests/fixtures/legacy-v0.sql`, migrations 0001–0018 versionadas e SQLite sintético descartável. Não leu o diário P1, banco real/staging ou AWS.

## Inventário reproduzido

O [inventário JSON](story-1-1-2-v0-0018-inventory-20261204.json) (SHA-256 `4b5ad23f381c4e6823c4e708c51346ba438b75cbfdfd7e1c663db9f0b41e9d38`) registra **todos** os 27 objetos `sqlite_schema` V0, dez tabelas, cada coluna (`table_xinfo`), FK, contagem e as dez linhas **sintéticas** completas da fixture. Também registra os 315 objetos e 52 tabelas do destino local 0018, colunas/FKs/contagens, hashes do SQL de cada objeto e bytes SHA-256 das 18 migrations. O arquivo da fixture tem SHA-256 `7e931d95f31383a300d5d4034555366e385838a56b3e2e26ac4ab028d4e7ed82`; seu catálogo exato é `b88b7cf1264a755c0d749abadc128926a246eaff2572dd1ef6fe80d2721f6215`. O destino reproduz o pin canônico `73448b5fa1f7817f11bb7e3cf4f335429775e4da535b9c798aeea03ec942e4af` de `REVISION_IDENTITY_SCHEMA_PINS.target`. Node `v26.14.0`, SQLite `3.54.1`, `SEND_ENABLED=false`, `TEST_SEND_ENABLED=false`, `now=2026-12-04T12:00:00.000Z`.

O ensaio de referência aplicou o runner existente à **fixture descartável**. As dez tabelas e linhas originais ficaram exatamente iguais antes/depois por comparação de resultados completos, na ordem `rowid`; as 18 linhas de `schema_migrations` e uma linha em cada uma de `campaign_queue_campaign_counts`, `campaign_queue_control_state` e `campaign_queue_quota` explicam o total de 31 linhas no destino. As outras 38 tabelas novas estão vazias nessa fixture. **Essa igualdade é observação do runner, não regra aprovada para a nova rota.** O ensaio demonstra apenas que o destino canônico é construível localmente com esses dados; o runner existente não é a rota V0→nova geração pedida pela story.

Receita de auditoria local: abrir `tests/fixtures/legacy-v0.sql` em SQLite descartável, consultar `sqlite_schema` ordenado por `type,name,tbl_name`, `PRAGMA table_xinfo` e `PRAGMA foreign_key_list` para cada tabela, e comparar `SELECT * ... ORDER BY rowid` das dez tabelas antes/depois de `loadMigrations` + `applyUp` com os 18 arquivos versionados e `now` fixo acima. Consultar novamente catálogo/colunas/contagens, `schema_migrations` e o hash de `mainCheckpointMigrationCatalogue(db)`; remover o diretório temporário ao fim. O JSON é a captura dessa receita, ainda sem gerador/compilador selado, portanto AC2/AC6 da Story não estão fechados.

## Mapa V0→destino proposto, versão 1

Identificador candidato: `POSTA_LEGACY_V0_TO_MAIN_0018_MAP_V1`. A admissão requer o catálogo V0 exato, ausência de ledger/head/journal autenticado e um contrato explícito de **cada coluna, tipo SQLite, nulidade, relação, enum e linha**. Na fixture conhecida, as dez tabelas mantiveram nome, coluna e valor no ensaio do runner. Isso é referência para especificar tratamentos explícitos por campo, inclusive retenção histórica, invalidação ou recusa; não obriga a nova rota a copiar credenciais operacionais. O inventário JSON contém a lista exata de colunas e os valores falsos, sem transcrever os dados aqui.

| Tabela V0 / destino candidato | Linha sintética da fixture | Tratamento proposto, não aprovado |
| --- | --- | --- |
| `tenants` → `tenants` | Um tenant; `demo=0`, settings JSON de modo local | Copiar todos os quatro campos exatamente; JSON não autoriza canal/provedor. |
| `users` → `users` | Um usuário ligado ao tenant | Preservar cinco campos, inclusive hash/senha como dado histórico; uso para autenticação nova exige decisão separada. |
| `sessions` | Uma sessão ligada ao usuário | O runner copiou três campos. Na nova rota, copiar para a tabela operacional pode reativar o token: `server/session-identity.mjs` consulta `sessions` diretamente. Decidir retenção histórica fora da tabela operacional versus carregar/inutilizar com prova e teste antes de aprovar o mapa. |
| `entities` → `entities` | Uma entidade `campaigns`, `paused`, modo local | Preservar cinco campos e bytes de `data`; não criar revisão/aprovação compacta. |
| `contacts` → `contacts` | Um contato `unsubscribed`, `consent=1` | Preservar nove campos sem converter o bit em consentimento novo; supressão prevalece. |
| `suppressions` → `suppressions` | Uma supressão do mesmo contato/tenant | Preservar três campos e exigir vínculo consistente, sem apagar/relaxar bloqueio. |
| `jobs` → `jobs` | Um job `suppressed`, modo local, `provider_id` e `error` nulos | Preservar 15 campos; não reclassificar como pronto/pendente de envio. |
| `job_feedback` → `job_feedback` | Um feedback `complained` do job | Preservar três campos e vínculo; não inferir confirmação SNS autenticada. |
| `provider_events` → `provider_events` | Um evento `Complaint` com provider sintético | Preservar quatro campos; não fabricar `sns_event_identities`. |
| `meta` | Uma chave de assinatura **falsa** da fixture | O runner manteve o par chave/valor. Decidir retenção histórica versus carregar/inutilizar a chave antes da nova rota; a cópia persistente não prova que a chave perdeu efeito ou autoridade. |

Destino adicional: `schema_migrations` deve conter as 18 entradas canônicas com checksums dos **mesmos arquivos**; três tabelas de controle/fila têm uma linha derivada conforme migration 0017, a ser comparada por oráculo independente. Todas as outras tabelas novas ficam vazias para esta fixture: nenhuma aprovação, revisão, consentimento, operação, sessão operacional, identidade SNS, job agendado ou linhagem autenticada é sintetizada. As 52 tabelas, colunas, FKs e contagens estão no inventário, sem omissão por grupo.

### Campos mínimos do plano selado futuro

O artefato futuro precisa declarar `protocol/version`, digest de bytes da fixture e do catálogo de origem, contrato de linhas/tipos, `sourceClass=LEGACY_UNANCHORED`, pin do catálogo de destino 0018, lista ordenada de 18 caminhos/checksums de migrations, digest do mapa/compilador/auditor/readsets, identidade estável da tentativa e política de recusa. Esses campos são **proposta de formato**, não um plano compilado ou assinado. Não substituir o plano V1 0010–0012→0013 nem o de sucessão V2; verificadores antigos devem continuar aceitando somente suas próprias origens.

## Recusas, oráculos e decisões abertas

Antes de transformação, falhar fechado se houver objeto/coluna/tipo não previsto, FK quebrada, dado de enum ou JSON sem regra, linha órfã, token/ID duplicado, ledger/head/journal de outra rota, cópia ou sidecar divergente. Uma resposta perdida deve reconciliar pela identidade da tentativa; não repetir cegamente. A prova positiva mínima compara por tabela e coluna os bags tipados completos das dez tabelas, compara as 18 entradas do ledger com checksums versionados, audita as três linhas derivadas e confirma vazias as outras 38 tabelas. Uma segunda execução, dois candidatos e reabertura entre processos precisam de vetores específicos da Story AC5.

Vetores candidatos para @qa: fixture exata; coluna extra em `contacts`; mesma coluna com tipo SQLite diferente; contato `unsubscribed` com supressão ausente; job pendente/pronto; feedback órfão; evento `Complaint` sem vínculo verificável; `meta` inesperado; tabela/trigger/índice adicional; ledger 0001 preexistente; head V2 presente; WAL/SHM divergente; troca de arquivo/identidade após inventário; duas tentativas concorrentes; crash ou resposta perdida em cada fronteira. Somente a fixture exata foi executada neste recorte. Os demais são **vetores propostos**, sem resultado de teste ainda.

**Decisões pendentes de @architect/@po:** (1) retenção histórica versus carregar/inutilizar `sessions` e `meta.signing_key`, com teste de que token e chave legados não conferem acesso/autoridade na nova rota; (2) política para outros estados reais de `jobs`, `contacts`, `entities` e eventos, que a única linha por tabela não cobre; (3) tratamento de dados órfãos, JSON legado e vínculos que não têm FK no V0; (4) contrato administrativo separado para baseline/assinaturas/testemunho sem predecessor autenticado. Até essas decisões e os vetores serem aprovados, o mapa é fixture-only e a Story permanece `Draft`. Mesmo depois, esta evidência não autentica transações V0 nem prova frescor, contenção, autoridade, seleção, agenda ou envio.

## Verificações desta proposta documental

`git diff --check`, JSON parse, `npm run lint`, `npm run typecheck`, `npm run build` e `npm test` passaram. Lint registrou seis informações sem erro; `npm test`: 2.281 testes, 2.187 PASS, zero falhas, 94 skips. Logs locais de lint/build/test em `/tmp/posta-112-map-{lint,build,test}.log` têm SHA-256 respectivamente `f294e31fe1911c9b734eaa8ea4e5d05480db6c1a7c17b1c3ff6dc90f59446b85`, `9982a4afe2bfffe48c0e365d2473fd0cbcd442ba2da2c027bd81a927eeec5842` e `9566bb05eab892415fbdb37525fe115f1bdba43887578f3c1289e105bed48af0`. Esses gates não exercitam os vetores candidatos nem transformam a Story em `Ready`.
