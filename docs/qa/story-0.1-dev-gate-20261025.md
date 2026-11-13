# Quality Gate independente @dev — Story 0.1

- **Data:** 2026-10-25
- **Revisor:** @dev, independente da autoria
- **Story:** `docs/stories/0.1.story.md` — versão documental 0.4.0, Status `InReview`
- **Método:** revisão manual; CodeRabbit está desabilitado em `.aiox-core/core-config.yaml`
- **Veredito:** **FAIL**

## Resumo executivo

Os sete testes específicos de migrations e os quatro gates constitucionais passam, e a implementação tem pontos positivos: schema baseline estruturalmente equivalente ao legado, ledger com checksum/ordem, transações para `up`/`down`, recusa prévia de migration irreversível, comandos de leitura em conexão SQLite `readOnly` e nenhum carregamento de provedor.

O gate não pode ser aprovado porque a revisão independente reproduziu três falhas de severidade alta:

1. existe uma janela concorrente entre a conclusão do backup e a aquisição do lock de escrita da migration;
2. a evidência dos oito grupos ignora campos críticos que a arquitetura exige preservar;
3. o `preflight` retorna `ready: true` com fila ativa e os dois gates de envio habilitados.

Há ainda exposição de paths absolutos nas saídas mutáveis/erros e incompatibilidades portáveis no tratamento de paths. A aprovação requer correção e nova execução deste gate.

## Achados por severidade

### HIGH — DEV-GATE-001 — Backup não representa necessariamente o estado no início da mutação

**Evidência de código:** `applyUp` cria e verifica o backup nas linhas 321–328 de `server/migrations/runner.mjs` e só executa `BEGIN IMMEDIATE` na linha 329. `applyDown` repete a ordem nas linhas 396–404. O parâmetro `db` recebido por `createPreMutationBackup` não é usado; a cópia é feita por outro processo/conexão, via Python, nas linhas 234–298.

**Reprodução isolada executada:** foi criado um banco temporário a partir de `tests/fixtures/legacy-v0.sql`, com 64 MiB de padding para tornar observável a fase de hash/manifesto. Um segundo processo aguardou a cópia SQLite existir e então inseriu/commitou um segundo contato antes de `BEGIN IMMEDIATE`; em paralelo, `applyUp` concluiu normalmente.

```text
childExit=0
backupContacts=1
manifestContacts=1
sourceContactsAfterMigration=2
backupMatchesMutationStart=false
```

O backup é internamente íntegro, mas não contém uma escrita confirmada antes do começo da transação da migration. Em restauração, essa escrita seria perdida. O mesmo intervalo existe em `down`. Isso viola a garantia de recuperação de NFR-008 e o requisito arquitetural de backup consistente antes da migração.

**Correção necessária:** adquirir/quiescer o escritor antes do snapshot e manter a exclusão até o commit/rollback, ou implementar protocolo equivalente que prove que o backup corresponde ao estado protegido imediatamente anterior à mutação. Adicionar teste concorrente para `up` e `down` que demonstre que uma escrita concorrente é incluída no backup ou bloqueada até depois da migration.

### HIGH — DEV-GATE-002 — Comparador dos oito grupos não protege dados críticos

**Evidência de código:** `essentialQueries`, linhas 30–42 de `server/migrations/runner.mjs`, seleciona somente:

- `users`: `id, tenant, email, name`, omitindo `password`;
- `jobs`: `id, tenant, campaign, contact, email, status, mode, token, provider_id, error, created`, omitindo `html`, `subject`, `sender` e `reply_to`;
- `feedback`: apenas `job_feedback`, sem `provider_events`.

`captureEssentialState` calcula chaves/hash somente sobre essas projeções nas linhas 63–80. Assim, a comparação pode permanecer verde quando dados persistidos mudam. A arquitetura, §10, exige explicitamente que jobs materializados preservem HTML, destinatário, token, modo e estados; NFR-012 também inclui eventos existentes.

**Reprodução isolada executada:** sobre a fixture em memória, o snapshot foi capturado antes e depois de alterar `jobs.html`, `jobs.subject`, `jobs.sender`, `jobs.reply_to` e `users.password`.

```text
protectedColumnsActuallyChanged=true
eightGroupComparatorDetectsChange=false
jobsSha256Before=28d460...  jobsSha256After=28d460...
usersSha256Before=b3b94... usersSha256After=b3b94...
```

Os testes atuais comprovam apenas que os campos projetados ficaram iguais; não comprovam preservação integral dos grupos nem dos invariantes específicos.

**Correção necessária:** comparar todas as colunas persistidas relevantes, preferencialmente por snapshot/hash de linha schema-aware; incluir `provider_events` e explicitar a política para credenciais/sessões. Adicionar teste negativo que muta cada campo protegido e exige divergência detectada.

### HIGH — DEV-GATE-003 — `preflight` dá sinal verde em estado operacional inseguro

**Evidência de código:** `inspectDatabase` informa fila e gates nas linhas 203–207 de `server/migrations/runner.mjs`, porém `ready` considera apenas integridade, FKs e histórico de migrations nas linhas 217–222. `applyUp`/`applyDown` também não recusam fila ativa nem gates ligados. `scripts/db-migrate.mjs` não carrega `dotenv/config`, enquanto o runtime real o faz em `server/index.mjs:1`.

**Reprodução isolada executada:** em banco temporário, um job foi marcado como `queued`, ambos os gates foram passados como `true` e a migration `0001` permaneceu pendente. A inspeção retornou:

```json
{
  "ready": true,
  "activeQueue": 1,
  "gates": { "send": "enabled", "testSend": "enabled" },
  "pending": ["0001"],
  "integrity": "ok"
}
```

Em outra execução isolada da CLI, as variáveis foram removidas do shell enquanto o `.env` local continha `SEND_ENABLED=false`; o processo retornou `send=unset` e `testSend=unset`. Portanto, o comando não necessariamente avalia a mesma configuração do servidor.

A arquitetura §10 exige, antes de produção, fila inativa/contida e gates desligados. Um campo denominado `ready` que ignora essas condições não é fail-closed e pode induzir operação mutável em momento inseguro, embora esta revisão não tenha produzido qualquer envio.

**Correção necessária:** separar `databaseValid` de `readyForMigration`, fazendo a prontidão operacional exigir fila inativa/contida e gates não habilitados; alinhar explicitamente a origem da configuração com o runtime ou exigir valores explícitos e verificáveis. Cobrir fila ativa, gates ligados/ausentes e divergência entre ambiente e `.env` com testes negativos.

### MEDIUM — DEV-GATE-004 — Paths absolutos vazam e o tratamento não é portável

**Evidência de código:** o resultado mutável inclui o objeto completo de backup, cujo manifesto contém `source`, `destination` e `manifestPath` absolutos (`server/migrations/runner.mjs:272–298,357–362,427–432`). Erros devolvem `error.message` sem sanitização (`scripts/db-migrate.mjs:83–85`). A CLI extrai nome com `split("/")` nas linhas 50 e 71 e detecta o módulo principal com `new URL(...).pathname` na linha 79, em vez de `basename`/`fileURLToPath`.

**Reprodução isolada executada:** um `up` bem-sucedido expôs o path absoluto do banco e do diretório de backup. Ao apontar `--backup-dir` para um arquivo inválido, a saída JSON estruturada incluiu o path absoluto do diretório temporário. `status`/`preflight` normais ocultam o diretório em POSIX, mas a lógica atual pode expor o path completo em Windows.

**Correção necessária:** resumir/redigir paths na saída de console e sanitizar erros; manter paths completos somente no manifesto privado `0600`; usar `basename` e `fileURLToPath`.

## Rastreabilidade dos critérios de aceitação

| AC | Resultado | Evidência independente |
| --- | --- | --- |
| AC1 | PASS | Baseline `0001`, catálogo ordenado, ledger persistente e validação de checksum/ordem existem. Comparação canônica por `table_info`, FKs e índices confirmou equivalência estrutural das 10 tabelas do schema legado com `CURRENT_SCHEMA_SQL`. |
| AC2 | **FAIL** | Os quatro comandos existem e `status`/`preflight` usam conexão `readOnly`, mas o preflight sinaliza `ready` com fila/gates inseguros e pode observar configuração diferente do runtime. |
| AC3 | **FAIL** | Backup, integridade, SHA-256, manifesto e modos privados existem, porém o snapshot pode ficar defasado antes de a migration adquirir o lock (DEV-GATE-001). |
| AC4 | **FAIL** | Fixture e oito nomes de grupo existem, mas hashes/projeções omitem campos críticos e eventos; corrupção pode passar despercebida (DEV-GATE-002). |
| AC5 | PASS | Segundo `up` retorna `changed=false`, não cria outro backup e preserva o snapshot projetado. |
| AC6 | PASS | Testes preservam os valores de gates recebidos, não importam provider e registram `externalSends=0`; nenhum envio foi realizado. O significado operacional dos gates no preflight permanece coberto por DEV-GATE-003. |
| AC7 | PASS | Todos os alvos são pré-validados antes da mutação; baseline irreversível é recusada antes de backup/transação, e rollback reversível de teste é transacional. |
| AC8 | CONCERNS | `docs/migracoes.md` cobre comandos, compatibilidade e limites, mas superestima a suficiência do backup/preflight e da comparação dos oito grupos diante dos achados deste gate. |

## Reexecução de testes e gates

Todos foram executados separadamente na revisão:

| Comando | Resultado |
| --- | --- |
| `node --test tests/migrations.test.mjs` | PASS — 7/7, exit 0, aproximadamente 694 ms |
| `npm run lint` | PASS — Biome verificou 43 arquivos, exit 0 |
| `npm run typecheck` | PASS — exit 0 |
| `npm test` | PASS — 75/75, `externalSends=0`, exit 0, aproximadamente 2,4 s |
| `npm run build` | PASS — Vite 7.3.7, 1.594 módulos, exit 0, aproximadamente 940 ms |

Os testes automatizados não exercitam as três condições altas reproduzidas acima; por isso, o verde dos gates não altera o veredito manual.

## Inspeções complementares

- **Schema:** equivalência estrutural canônica `true`; 10 tabelas (`contacts`, `entities`, `job_feedback`, `jobs`, `meta`, `provider_events`, `sessions`, `suppressions`, `tenants`, `users`). A diferença textual observada decorre apenas de `IF NOT EXISTS`.
- **Atomicidade:** a falha controlada dentro de `up` desfaz schema e ledger; `down` pré-valida todos os passos antes de começar. A atomicidade da transação não corrige a janela do backup.
- **Ledger:** migration desconhecida, checksum divergente e ordem não prefixada são recusados; a migration aplicada registra checksum dos bytes do arquivo.
- **Somente leitura:** `status`/`preflight` abrem `DatabaseSync(..., { readOnly: true })`; os testes mantêm o hash do banco.
- **Idempotência:** segunda execução sem pendências não repete migration/backfill e não cria backup.
- **Compatibilidade:** revisão executada em Node `v25.8.1` e npm `11.16.0`; o projeto declara Node `>=22.13`. `node:sqlite` funcionou neste ambiente. O backup requer `python3`, dependência operacional externa sem preflight/version check próprio.
- **Segurança manual:** as oito buscas previstas para segredos, shell injection, SQL injection, `eval`, XSS, CORS e padrões perigosos não encontraram execução suspeita no escopo; ocorrências de `password`/`token` são nomes de colunas ou dados sintéticos. Não há import/chamada de provedor nas migrations/testes.
- **Dependências:** `npm audit --omit=dev --json` terminou com exit 1 por três achados já presentes: `body-parser` high indireto, `ip-address` moderate indireto e `nodemailer` moderate direto; 0 critical. A Story 0.1 não adicionou dependências, então isso é risco herdado e não a causa deste FAIL.

## Hashes dos artefatos revisados

| Artefato | SHA-256 |
| --- | --- |
| `server/migrations/0001-current-schema.mjs` | `00da82687fb59229b38696d3f70220781ba4a7af072fb856fdbc3599eb1b67e0` |
| `server/migrations/runner.mjs` | `7c7d63b8943d1d2744e704efc2ed0b0c451d0ac8005f458852e525c2bd66fa24` |
| `scripts/db-migrate.mjs` | `b5bdc88541c4ce29e4b1ece223af0801578aa5f41c3a2458013be75871068231` |
| `server/db.mjs` | `ed21e8263c55c43780cfa3a10a39157ecb21d224d3a6ff68a9fd52482c3fee41` |
| `tests/fixtures/legacy-v0.sql` | `cb6fe85c2144e31afedfd496ca437543deee2885426e71f89f6f9396609f35f8` |
| `tests/migrations.test.mjs` | `f9cc34bb61b2aae7e3f01a03fb59aff7f8b11b8dbfc0dda31a1c1c52e6e1284d` |
| `docs/migracoes.md` | `a066584f2c0e4e1fc447fbf5326933b548842276a1eb2229e7632c6fcb801781` |
| `.ai/story-0.1-migrations-evidence-2026-10-25.md` | `c79eee2635e7d0256228ee565662c16cadea6377403fed1b5d1e2a9465a1a54d` |

### Artefatos protegidos preservados

| Artefato | SHA-256 após a revisão |
| --- | --- |
| `data/posta.sqlite` | `b4a5305fd0f2f170785a572e0293c3a845a18b2ba96d50224646c6cfec9059d9` |
| `.env` | `2bc17a37199c3db2ffd694e8708232fe73f0bcf744be906d5bae60b12bb69d3f` |
| `.env.example` | `f986ff072b26164fec8f692f89788708e7e324587564b1cfc5c0e758e63f1333` |

## Limites e não ações

- Todas as mutações e reproduções usaram bancos/diretórios temporários isolados; fixtures foram removidas ao final.
- A base `data/posta.sqlite` foi apenas hasheada; não foi aberta nem migrada por esta revisão.
- Nenhum `.env`, gate, provider, worker, fila operacional, runtime publicado ou infraestrutura foi alterado.
- Não houve envio, deploy, commit, criação de branch, remote ou push.
- A consulta ao registry ocorreu apenas por `npm audit`; não houve acesso a provedor/produção.
- Este gate comprova comportamento local no ambiente acima; não comprova restauração em host publicado, integração CI, deploy nem operação real.

## Condição para nova revisão

Corrigir DEV-GATE-001, DEV-GATE-002 e DEV-GATE-003, adicionar testes negativos reproduzíveis correspondentes e tratar DEV-GATE-004. Depois, reexecutar testes específicos, lint, typecheck, suíte completa, build, auditoria proporcional e preservação dos hashes operacionais. Até isso ocorrer, a Story 0.1 deve permanecer sem aprovação do quality gate.
