# Migrações SQLite e preflight operacional

Procedimento local introduzido pela Story 0.1 em 25/10/2026. Ele versiona o schema e produz evidência antes de mudanças, mas não autoriza operar a base publicada, implantar código ou habilitar envios.

## Contrato

O catálogo ordenado fica em `server/migrations/`. Cada arquivo tem ID de quatro dígitos, nome, descrição, checksum calculado sobre os bytes do arquivo, função `up`, validador obrigatório `validateSchema`, indicador de reversibilidade e, quando reversível, função `down`. A tabela `schema_migrations` registra ID, nome, checksum, instante UTC, reversibilidade e descrição.

Cada migration deve fornecer um `validateSchema(db)` que verifique o contrato completo de sua versão resultante, inclusive objetos, restrições e invariantes aplicáveis. A leitura valida a última versão aplicada e o preflight da próxima; cada `up` valida seu resultado antes de continuar, e `down` valida o contrato da versão remanescente antes de confirmar. Uma migration sem validador é recusada. Testes de versões futuras devem comprovar esse contrato e a compatibilidade de rollback; a existência do método não demonstra por si só a qualidade da validação.

O ledger existente é validado antes de ler seu histórico: sua definição e os objetos associados devem coincidir exatamente com os criados por esta versão, inclusive chave primária, `NOT NULL`, `CHECK` e autoíndice; índices e triggers adicionais são recusados. A comparação é intencionalmente conservadora e pode rejeitar DDL semanticamente equivalente, exigindo análise manual. Os metadados das versões aplicadas também são conferidos contra o catálogo. `status` e `preflight` expõem `ledgerCompatibility` e declaram o banco inválido quando o contrato diverge; `up`/`down` recusam antes de criar backup ou mudar o schema.

O baseline `0001-current-schema.mjs` materializa o schema atual de maneira idempotente. Ele é deliberadamente irreversível: remover as tabelas atuais destruiria dados. Um `down` que o alcançasse é recusado antes de backup ou transação e orienta correção forward.

Antes de aplicar o baseline, o preflight compara o DDL de cada objeto existente com o schema de referência em memória, além de conferir colunas, foreign keys e índices. Ele admite variações de espaços e maiúsculas em palavras não literais; SQL com sintaxe não reconhecida, objetos extras (incluindo índices, views e triggers), alterações de collation, unicidade, conflitos ou CHECK é recusado. A tabela de ledger do runner é exceção. Tabelas e índices previstos ausentes podem ser criados pelo baseline; depois da criação todos são conferidos. Essa política conservadora pode rejeitar schemas semanticamente equivalentes: analise divergências apenas em cópia antes de qualquer decisão operacional.

Antes de `up` ou `down`, a API compara o caminho canônico do arquivo principal reportado pela conexão SQLite com o caminho informado, além do dispositivo e inode. Symlinks que resolvem para o mesmo nome são aceitos; hardlinks com nomes distintos são recusados, pois em WAL cada nome pode ter arquivos auxiliares diferentes. O backup usa o nome canônico da conexão. Antes e depois do backup verifica novamente a identidade e compara o digest de dados protegidos sob lock ao da cópia. O ambiente deve impedir renomeação/substituição dos arquivos SQLite e seus diretórios durante a operação: o nome reportado pelo SQLite e `stat` não provam a identidade do descritor aberto se um terceiro substituir o caminho antes da verificação. O digest parcial não garante cópia de todas as tabelas; essa garantia depende da API de backup SQLite sobre o caminho correto e do controle operacional dessa substituição.

`server/db.mjs` reutiliza o mesmo SQL do baseline para manter o bootstrap legado compatível. Ele não aplica migrations futuras silenciosamente. A partir desta versão, mudanças de schema precisam entrar no catálogo e ser aplicadas pela CLI antes de uma release que dependa delas.

## CLI sem banco implícito

Não existe caminho padrão. Todos os comandos exigem `--db`:

```bash
npm run db:migrate -- status --db /caminho/isolado/posta.sqlite
npm run db:migrate -- preflight --db /caminho/isolado/posta.sqlite
npm run db:migrate -- up --db /caminho/isolado/posta.sqlite --backup-dir /caminho/privado/backups
npm run db:migrate -- down --db /caminho/isolado/posta.sqlite --backup-dir /caminho/privado/backups --steps 1
```

`status` e `preflight` abrem um arquivo existente em modo somente leitura. Eles informam versão, migrations aplicadas/pendentes, divergência de checksum, `PRAGMA integrity_check`, violações de chave estrangeira, contagens essenciais, fila ativa e o estado dos gates. `databaseValid` inclui integridade, FKs, histórico e as verificações de compatibilidade fornecidas pelas migrations pendentes; o detalhe aparece em `schemaCompatibility`. Isso não certifica verificações que migrations futuras não implementem. `readyForMigration` só é verdadeiro quando, além disso, a fila está inativa e `SEND_ENABLED` e `TEST_SEND_ENABLED` estão explicitamente desabilitados. Não exibem valores de segredo e não criam tabela, job, retentativa ou arquivo de backup.

`up` e `down` abrem conexão mutável e adquirem `BEGIN IMMEDIATE` antes de inspecionar o estado e criar o snapshot. O lock de escritor permanece ativo enquanto o processo separado usa a API de backup SQLite, o manifesto é verificado, as migrations rodam e o commit/rollback termina. Leitores continuam permitidos pelo SQLite, mas outro escritor só prossegue depois do encerramento da transação. Assim não existe uma janela de escrita confirmada entre snapshot e migration.

O manifesto JSON privado (`0600`) contém origem e destino absolutos, timestamp UTC, tamanho, SHA-256, versão anterior, integridade, contagens dos oito grupos e o digest do estado protegido. Saída normal e erros mostram apenas nomes de arquivo ou mensagens redigidas; paths absolutos ficam restritos ao manifesto privado. Falha de lock, cópia, integridade, escrita ou verificação do manifesto desfaz a transação e interrompe a operação.

O backup padrão fica em `migration-backups/` ao lado do banco, mas um diretório privado explícito é preferível. Um diretório existente deve ser privado, sem permissões para grupo ou outros; a CLI o recusa caso contrário e não altera suas permissões. O destino sempre é um arquivo novo e diferente da origem.

## Comportamento fail-closed

- Migrations aplicadas precisam formar um prefixo ordenado do catálogo local.
- Um checksum aplicado divergente ou uma versão sem arquivo local bloqueia `up` e `down`.
- Todas as migrations pendentes de um `up` executam na mesma transação `BEGIN IMMEDIATE` que protege o snapshot; uma falha desfaz também o ledger.
- `down` valida previamente todos os passos solicitados. Se qualquer passo não tiver reversão explícita, nenhum passo é executado.
- Reexecutar `up` sem pendências não cria backup, não repete backfill e não altera contagens.
- `up` e `down` recusam fila ativa e recusam gates `enabled`, `unset` ou `invalid` antes de criar backup ou alterar schema. Banco novo/fixture só pode ser migrado com os dois valores exatamente `false`; isso não flexibiliza produção.
- A CLI carrega `dotenv/config`, como o runtime, e preserva a precedência normal de variáveis já definidas no processo sobre `.env`. `SEND_ENABLED` e `TEST_SEND_ENABLED` são apenas observados como `enabled`, `disabled`, `unset` ou `invalid`; a CLI não os altera e não carrega provedor.

## Política do snapshot protegido

O snapshot é schema-aware: consulta `PRAGMA table_info` e inclui todas as colunas persistidas disponíveis de tenants, users, contacts, suppressions, entities de campaigns, jobs, job_feedback e provider_events. Por isso inclui, entre outros, `users.password` e `jobs.html`, `subject`, `sender` e `reply_to`. O grupo `feedback` agrega `job_feedback` e `provider_events`; settings mantém a visão específica `tenants.id/settings` exigida pelo AC4.

Sessões e metadados internos podem conter credenciais. Eles participam do digest protegido e registram apenas contagem e SHA-256 no manifesto/saída; chaves, tokens e valores nunca são serializados na evidência pública. Os oito grupos do AC4 continuam com contagens, chaves e hashes próprios, enquanto `sessions` e `meta` são grupos adicionais de segurança.

## Compatibilidade

| Release da aplicação | Schema aceito | Condição |
| --- | --- | --- |
| Piloto anterior à Story 0.1 | legado sem ledger (v0) | Continua legível; execute `up` primeiro em cópia e depois apenas em janela autorizada. |
| Story 0.1 | v0 ou `0001` | O runtime usa o schema atual; `0001` acrescenta somente o ledger sobre banco legado e cria o schema em banco vazio. |
| Migrações futuras | declarada pela migration/release | A release deve recusar versão incompatível; não presumir downgrade destrutivo. |

Rollback de código não implica rollback de banco. Prefira mudanças aditivas e correção forward. Um `down` só é permitido quando a migration declara e testa sua reversão; supressões e histórico nunca devem ser apagados para facilitar retorno.

## Verificação em cópia

Os testes usam `tests/fixtures/legacy-v0.sql`, que contém somente dados sintéticos sob `example.invalid`. Eles exercitam banco vazio e legado, idempotência, manifesto/hash, checksum divergente, falha transacional, migration irreversível e rollback reversível. A comparação dos oito grupos registra contagem, chaves e SHA-256 das linhas ordenadas antes/depois. Testes negativos alteram, uma a uma, todas as colunas protegidas descobertas no schema e exigem divergência; testes concorrentes determinísticos em `up` e `down` confirmam que uma escrita iniciada após o snapshot só é confirmada depois do commit da migration e, portanto, não pertence ao estado restaurável anterior.

Execute separadamente:

```bash
node --test tests/migrations.test.mjs
npm run lint
npm run typecheck
npm test
npm run build
```

Esses resultados comprovam o mecanismo local em fixtures. Não comprovam migração de produção, restauração no host, deploy, provedor ou envio real.
