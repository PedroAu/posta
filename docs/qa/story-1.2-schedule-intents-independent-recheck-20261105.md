# Revisão independente das correções — Story 1.2

Data: 2026-11-05. Escopo: fixtures locais SQLite em memória, Node 22.23.3; nenhum acesso à AWS ou banco operacional.

## Resultado

As três falhas apontadas na revisão anterior foram corrigidas nos casos reproduzidos. O parecer permanece **condicionado** à correção da integridade do ledger abaixo e à revisão das alterações subsequentes. A intenção de agendamento não materializa envio; a interface ainda não consome a nova situação da aprovação.

- Catálogo: alterações por SQL privilegiado em `sqlite_schema` com NUL em `sql` ou `name` e UTF-8 inválido em `sql` ou `tbl_name` foram rejeitadas pelo validador 0005.
- Auditoria: intenção inserida diretamente sem evento de criação retorna conflito nas operações de repetição e cancelamento; a listagem retorna `audit_inconsistent` e `approvalState: unavailable`.
- A listagem distingue aprovação `current`, `invalidated`, `expired` e `unavailable`; `status` continua independente. O painel ainda não usa `approvalState` nem oferece o fluxo de intenção de agendamento.
- Os testes direcionados de intenção, contrato de aprovação e migrações passaram 33/33; o teste adicional de integridade de catálogo passou 1/1. A fixture de migração verifica upgrade 0004→0005 e backup, sem demonstrar implantação real ou entrega de mensagens.

## Achado adicional — integridade do ledger

**Acesso necessário:** escrita SQL privilegiada em `schema_migrations`; não foi demonstrado caminho pelo fluxo normal da API.

Em fixture em memória com DDL exato do ledger e registros das migrations carregadas do projeto, executar `UPDATE schema_migrations SET checksum=checksum||char(0)||'extra' WHERE id='0005'` produz checksum de 70 bytes no SQLite. `readAppliedMigrations` lê TEXT truncado no NUL e `validateMigrationHistory` retorna `checksumMismatches: []`, sem identificar a alteração. O problema está no runner compartilhado, anterior e mais amplo que a migration 0005. Recomenda-se verificar tipo e bytes completos de todos os campos TEXT do ledger, rejeitar NUL/UTF-8 inválido e exercitar leituras, validação e upgrade em regressão.

## Evidência vinculada aos arquivos examinados

SHA-256:

- `server/migrations/0005-campaign-schedule-intents.mjs`: `147574a7fda078bec3bcc6057540b79aca5975cc7fdef5bd192628f8a50b25ca`
- `server/campaign-schedule-intents.mjs`: `c87f5d3ae513f2702c49416fc100a64fb2ba755f42e0805fb28fa39571bd7f38`
- `server/migrations/runner.mjs`: `d5514e335bf30c0f3caf1b8b0dcad7ed8c34c3f861d9efeaa13b9c8a5c3f8acd`
- `tests/schedule-catalog-integrity.test.mjs`: `57730675f726c649a37e454b90f3a17fb33c49042fac7e6b17e298a527f736cf`
- `tests/campaign-schedule-intents.test.mjs`: `5f23009d382e21cbc7cb0fcfa231e8de46309694fa155effad0ae7782cd4f1e2`

Qualquer alteração desses arquivos exige nova verificação vinculada aos hashes atualizados.

## Reavaliação do ledger — dados corrigidos e ressalva no catálogo

A versão revista de `readAppliedMigrations` verifica bytes e tipo SQLite dos cinco campos TEXT e o tipo/valor de `reversible`. A suíte `tests/migrations.test.mjs` passou 24/24 em Node 22.23.3. As fixtures cobrem NUL, UTF-8 inválido e BLOB em cada TEXT, recusa de `applyUp`, ausência de diretório de backup e preservação do campo corrompido; cobrem também migração legítima 0004→0005. Uma verificação independente adicionou BOM ao início de cada um dos cinco campos: em todos os casos o histórico resultou inválido. Não foi comparado independentemente o banco inteiro antes/depois de cada falha; não se deve interpretar o teste do campo e do backup como prova de igualdade byte a byte de todo o arquivo.

**Ressalva adicional, escrita SQL privilegiada:** `ledgerCompatibility` continua comparando strings convertidas do catálogo. Em banco de memória com DDL exato, `PRAGMA writable_schema=ON` seguido de `UPDATE sqlite_schema SET sql=CAST(CAST(sql AS BLOB)||X'006578747261' AS TEXT) WHERE name='schema_migrations'` mantém o sufixo bruto `006578747261`, mas `readAppliedMigrations` retorna normalmente. O validador do catálogo da 0005 lê bytes, porém validadores de versões anteriores excluem o ledger; a proteção precisa ser verificada e corrigida no comparador compartilhado. A reprodução não demonstra exploração por API nem alteração operacional.

SHA-256 da reavaliação: `server/migrations/runner.mjs` = `09f6db1ef064dfb7caa220e39bbc81ad8c9ec3e3088b0f3df4158c870c1b41af`; `tests/migrations.test.mjs` = `91d1b6dce10608395a57a1d5bd9968e1e070943698478d070771e59d8594544e`; migration 0005 = `147574a7fda078bec3bcc6057540b79aca5975cc7fdef5bd192628f8a50b25ca`.

Reabertura: em fixture temporária em arquivo, o catálogo com DDL do ledger seguido de NUL e `extra` continuou aceito por `readAppliedMigrations` após fechar e reabrir o SQLite. Os casos de BOM mencionados acima foram exercitados no conteúdo das linhas do ledger, não no catálogo; BOM nos campos do catálogo deve entrar na regressão da correção.

## Segunda reavaliação — correção do catálogo do ledger

A correção usa os bytes e classes SQLite de `type`, `name`, `tbl_name` e `sql` de todo o catálogo antes de filtrar e comparar o ledger; rejeita NUL, UTF-8 inválido e BOM. `tests/migrations.test.mjs` passou **25/25** em Node 22.23.3: a matriz de quatro campos × NUL/UTF-8/BOM/adulteração verifica rejeição antes e depois da reabertura ou rejeição pelo próprio SQLite ao abrir, não criação de backup quando o banco abre e igualdade do hash integral do arquivo fechado antes/depois da tentativa. A suíte também validou o upgrade legítimo 0004→0005 e backup. Em reprodução independente do caso original em arquivo temporário, o DDL do ledger com NUL e `extra` foi recusado tanto imediatamente quanto após reabertura.

Parecer: **aprovada a correção específica do catálogo e dos dados do ledger nos arquivos identificados abaixo**. A verificação não prova prontidão de produção nem comportamento de banco operacional.

SHA-256: `server/migrations/runner.mjs` = `2a23f8e70e9afe933928d16df67583606452714c5873dd6bd41917168181dc76`; `tests/migrations.test.mjs` = `7055fb5018267ab010df01f198560078541c1eea8cc507a541984ae869f3c74b`; `server/migrations/0005-campaign-schedule-intents.mjs` = `147574a7fda078bec3bcc6057540b79aca5975cc7fdef5bd192628f8a50b25ca`.
