# Bootstrap AIOX e Git exclusivamente local — 25/10/2026

## Resultado

O bootstrap brownfield local autorizado para o Posta foi concluído. O AIOX 5.4.1 está disponível na raiz, o Git local foi inicializado em `main` e as projeções foram limitadas ao Codex. Não existe remoto, commit, tag, autenticação externa, push, PR, deploy ou envio.

O workflow `environment-bootstrap.md` não foi executado literalmente porque seus critérios incluem autenticação e criação de repositório no GitHub. Foi usada uma adaptação menor e rastreável: o componente oficial `installAioxCore()` instalou o núcleo a partir da dependência já presente no projeto, com cache npm restrito ao workspace; depois, o sincronizador oficial gerou somente skills Codex.

## Escopo executado

- núcleo AIOX instalado em `.aiox-core/` no modo `project-development`;
- 1.187 arquivos instalados e dependências do núcleo resolvidas;
- 12 skills locais geradas em `.codex/skills/`, sem instalação global;
- `.aiox-core/core-config.yaml` adaptado aos caminhos reais do PRD, arquitetura, stories e documentos brownfield;
- GitHub, criação de PR/issue, semantic release, CodeRabbit, MCP, pvMind, AutoClaude e worktrees automáticos desativados;
- somente o alvo de IDE `codex` permanece habilitado;
- backlog configurado em `docs/stories`;
- proteção do framework ativada para modo de projeto;
- Git inicializado localmente em `main`, com zero remotos e zero commits.

## Preservação comprovada

| Artefato | SHA-256 antes | SHA-256 depois | Resultado |
| --- | --- | --- | --- |
| `package.json` | `57166d7458fa54b8b01a10c6f69ea138f54cd503cc2d2c99a302d48d18e4a975` | igual | Preservado |
| `package-lock.json` | `46b0347f597845a2f6df3905c3eb741a265f0de82c60c1b2ec6470a894001a12` | igual | Preservado |
| `README.md` | `490f9dcfbd9844dd64ee7e2a69adc738f3e55e29deda4f6b488b13e0883227d9` | igual | Preservado |
| `.env` | `2bc17a37199c3db2ffd694e8708232fe73f0bcf744be906d5bae60b12bb69d3f` | igual | Preservado |
| `.env.example` | `f986ff072b26164fec8f692f89788708e7e324587564b1cfc5c0e758e63f1333` | igual | Preservado |
| `data/posta.sqlite` | `b4a5305fd0f2f170785a572e0293c3a845a18b2ba96d50224646c6cfec9059d9` | igual | Preservado |
| árvore `server/` | `5592f01d03629ee5356f6cb028c00140d963b27852d5558749fc920c5bdd4565` | igual | Preservada |
| árvore `src/` | `f3b03888fbc50ca26836d47ed1747a5224a3b7d9efbb34f403dd09e603db41f5` | igual | Preservada |
| árvore `tests/` | `d6d6836906b1c06c21df9e374803a88b20b18893dd3a83824798d00a9ea44c9b` | igual | Preservada |
| árvore `scripts/` | `6cd01921d9086ecff4848461dd84f780d22a57053859060d6897d198fa038055` | igual | Preservada |

`SEND_ENABLED` continuou `false`. `TEST_SEND_ENABLED` continuou ausente no `.env`; nenhuma chave foi criada ou ativada. Nenhum provedor foi chamado e nenhuma mensagem externa foi transmitida.

## Validações

| Verificação | Resultado | O que comprova |
| --- | --- | --- |
| `aiox config validate` | PASS | YAML e estrutura base da configuração são aceitos pelo AIOX |
| `aiox validate --detailed` | PASS, 1.172/1.172, integridade 100% | Arquivos cobertos pelo manifesto local correspondem à instalação |
| Validador Codex `--strict` | PASS, 12 skills | Projeções Codex correspondem aos agentes instalados |
| `npm test` | PASS, 68/68 | Regressão local existente continua verde, sem envio externo |
| `npm run build` | PASS | TypeScript e bundle Vite continuam compilando |
| Git local | `main`, 0 remotos, 0 commits | Nenhuma publicação ou histórico foi criado |

O `aiox doctor --json` retornou 9 PASS, 2 WARN e 7 FAIL. Os FAILs de `settings.json`, `CLAUDE.md`, skills/comandos/hooks Claude são esperados porque a instalação foi deliberadamente limitada ao Codex; nenhum `doctor --fix` foi executado. O finding de portabilidade aponta um caminho de máquina já existente em `scripts/prepare-esocial-campaign-drafts.mjs`; a árvore `scripts/` manteve o mesmo hash e esse débito não foi criado pelo bootstrap.

Ainda não existem scripts separados `npm run lint` e `npm run typecheck`; o build atual executa `tsc -b`, mas isso não satisfaz sozinho o gate constitucional completo. Essa lacuna deve ser tratada por story antes de qualquer pre-push.

## Arquivos e estado local

Criados:

- `.aiox-core/` e seu `node_modules` local;
- `.codex/skills/` com 12 projeções;
- `.aiox-installation-config.yaml`;
- `.aiox/config.yaml` e `.aiox/environment-report.json`;
- `.git/`, sem remoto ou commit;
- backup recuperável em `.local-backups/aiox-bootstrap-20261025/pre/`;
- cache de instalação em `.local-cache/aiox-npm/`;
- este relatório.

Alterados:

- `.gitignore`, apenas para ignorar framework/projeções/estado/cache/backups locais;
- `.aiox-core/core-config.yaml`, dentro da dependência local ignorada;
- índice e registro de prontidão da documentação.

O repositório recém-inicializado vê o projeto existente como não rastreado, pois nenhum baseline/commit foi autorizado. Não foi feito `git add`.

## Gates que continuam separados

Este bootstrap não promoveu stories, não implementou a Story 0.1 e não autorizou commit, remoto, push, deploy, teste externo, mudança de `SEND_ENABLED`/`TEST_SEND_ENABLED`, contratação ou envio. A promoção da Story 0.1 continua pertencendo ao Product Owner após nova validação dos requisitos formais.

