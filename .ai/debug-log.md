# Debug log

## 2026-10-25 — Story 0.0

- A primeira validação da configuração do Biome rejeitou três nomes/grupos de regra incompatíveis com o schema 2.6.3 (`noNewSymbol`, `style.noVar`, `suspicious.noGlobalEval`). A configuração foi corrigida para regras existentes e grupos válidos; `npm run lint` passou depois da correção.
- O primeiro harness negativo de typecheck foi criado fora do projeto e falhou por resolução de `@types/node` (`TS2688`), não pelo erro de tipo pretendido. O harness foi repetido em diretório temporário isolado dentro do projeto, produziu o `TS2322` esperado e removeu integralmente as fixtures.
- `npm audit --omit=dev` e `npm audit` retornaram exit 1 por achados preexistentes fora das duas dependências adicionadas. Os caminhos foram conferidos com `npm explain`; nenhuma correção automática ou atualização fora do escopo foi aplicada.
- A API de Decision Logging não encontrou `HEAD` porque o repositório local ainda não possui commits e gerou instrução padrão com revisão desconhecida. O log foi ajustado para rollback seletivo local, sem comando destrutivo.

## 2026-10-25 — Story 0.1

- A primeira tentativa de atualização documental incluiu um contexto incorreto para `docs/README.md`; `apply_patch` falhou atomicamente e nenhum arquivo daquele patch foi alterado. O patch foi reaplicado com o cabeçalho real.
- O primeiro teste de processo permitia `--migrations-dir` na CLI para injetar uma migration reversível. A revisão manual identificou que isso ampliava desnecessariamente a superfície de execução de código local; a opção pública foi removida. O runner continua aceitando diretório explícito apenas como API de teste, e a CLI usa exclusivamente o catálogo versionado do projeto.
- Nenhuma falha de implementação se repetiu três vezes. Todos os bancos/manifestos de teste foram removidos em blocos `finally`.

### Rework do quality gate @dev

- O gate independente encontrou uma janela entre o backup e `BEGIN IMMEDIATE`. A ordem foi invertida: o lock de escritor agora é adquirido antes da inspeção/snapshot e mantido até commit/rollback. O backup pela conexão Python continuou legível sob o lock RESERVED; testes concorrentes determinísticos em `up` e `down` confirmam que outro escritor tenta durante a migration e só confirma depois do commit.
- As projeções fixas omitiam campos protegidos. O snapshot passou a descobrir todas as colunas por `PRAGMA table_info`, agrega `provider_events` ao grupo feedback e adiciona digests sem chaves/valores para sessions e meta. O teste negativo altera individualmente `users.password`, quatro campos materializados de jobs, evento, sessão e credencial e exige mudança do digest correspondente.
- `ready` misturava validade estrutural com prontidão operacional. O contrato agora separa `databaseValid` de `readyForMigration`; fila ativa e qualquer gate `enabled`/`unset` bloqueiam a mutação antes do backup. A CLI carrega `dotenv/config` como o runtime, mantendo precedência do ambiente explícito.
- O retorno mutável inicialmente ainda carregava paths absolutos dentro do objeto do runner, embora a CLI os resumisse. A revisão do rework removeu esses paths também da API pública do runner e encapsulou falhas de backup em mensagem sem path; origem/destino absolutos permanecem apenas no manifesto `0600`.
- A primeira versão dos testes de rework referenciava `backup.manifestPath`/`backup.manifest.destination`. Depois da redução do contrato público, os testes foram ajustados para resolver os basenames dentro do diretório temporário explícito. `node --test tests/migrations.test.mjs` passou com 11/11 após o ajuste.
