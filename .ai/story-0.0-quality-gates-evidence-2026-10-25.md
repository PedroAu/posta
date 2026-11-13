# Story 0.0 — evidência local dos gates de qualidade

- Data: 2026-10-25
- Executor: `@dev`
- Modo: `yolo`
- Escopo: lint e typecheck locais; sem branch, commit, remoto, CI, deploy, servidor, provedor ou envio.

## Inventário e decisão

O inventário encontrou 39 arquivos lintáveis mantidos no escopo: 38 arquivos JS/TS (frontend TypeScript/TSX e React em `src/`; ESM `.mjs` em `server/`, `scripts/` e testes; TypeScript em `tests/e2e/`; e `vite.config.ts`/`playwright.config.ts`) mais `src/styles.css`.

Foi selecionado `@biomejs/biome` 2.6.3, fixado como `devDependency`, por cobrir ESM, TypeScript/TSX e JSX/React com um único pacote e sem parser/plugins adicionais. Alternativas consideradas:

- ESLint 10.13.0 + `@eslint/js` 10.0.1 + `typescript-eslint` 8.72.0: compatíveis com o Node suportado, mas exigiriam três pacotes e configuração maior.
- Prettier 3.9.10: já presente, mas é formatador e não substitui lint semântico.

O preset recomendado do Biome identificou dívida brownfield fora do escopo, principalmente acessibilidade, especificidade CSS e retornos em callbacks; corrigir runtime estava proibido nesta story. A linha de base preserva o preset recomendado, registra 17 exceções nomeadas para essas categorias preexistentes e mantém 39 salvaguardas explícitas: 14 de correção, 1 de segurança e 24 de construções suspeitas/estilo seguro. Não há exclusão de arquivo mantido, `ignore` inline nem desabilitação global do linter.

Para o typecheck, `tsconfig.quality.json` estende o `tsconfig.json` estrito, usa `noEmit` e inclui `src/**/*.ts(x)`, `vite.config.ts`, `playwright.config.ts` e `tests/e2e/**/*.ts`. `@types/node` 22.20.5 foi fixado como `devDependency` para o runtime mínimo Node 22 do projeto.

## Gates positivos independentes

| Comando | Exit code | Resultado |
| --- | ---: | --- |
| `npm run lint` | 0 | 39 arquivos verificados; nenhum fix aplicado |
| `npm run typecheck` | 0 | TypeScript sem emissão; Vite/build não invocados |
| `npm test` | 0 | 68/68 testes aprovados |
| `npm run build` | 0 | `tsc -b` e Vite 7.3.7 concluídos |

A suíte registrou `externalSends: 0` no cenário de 15.000 contatos, usando API sintética, SQLite em memória e AWS falsa; os demais cenários de transporte/provedor usam adaptadores controlados. Não houve execução de servidor operacional ou acesso a `data/posta.sqlite`.

## Provas negativas isoladas

Um harness local criou fixtures em diretório temporário `.tmp-quality-negative-*`, executou os binários locais e removeu o diretório em `finally`:

- `debugger;` → Biome `lint/suspicious/noDebugger`, exit 1.
- `const value: string = 42;` → TypeScript `TS2322`, exit 2.
- `fixtures-removed=true`; busca posterior não encontrou diretórios temporários residuais.

## Integridade e limites

| Alvo | Antes | Depois | Resultado |
| --- | --- | --- | --- |
| `src/` + `server/` + `scripts/` + `tests/` | `7c971310880e6145dae7234db415c87eaf8a275e28d50346b414f49b6c552f4f` | mesmo hash | sem alteração |
| `infra/` | `93fb27922e27b2a8d608590ab474b7ca4b7c961a1eb09c1dd27e7e8371f69456` | mesmo hash | sem alteração |
| `data/posta.sqlite` | `b4a5305fd0f2f170785a572e0293c3a845a18b2ba96d50224646c6cfec9059d9` | mesmo hash | sem acesso/mutação |
| `.env` | `2bc17a37199c3db2ffd694e8708232fe73f0bcf744be906d5bae60b12bb69d3f` | mesmo hash | `SEND_ENABLED=false`; `TEST_SEND_ENABLED` ausente, como antes |
| `.env.example` | `f986ff072b26164fec8f692f89788708e7e324587564b1cfc5c0e758e63f1333` | mesmo hash | ambos os gates permanecem `false` |

Os scripts existentes `dev`, `start`, `test`, `build`, `test:e2e` e `verify:ui` foram preservados byte a byte no `package.json`; somente `lint` e `typecheck` foram adicionados. O build regenerou `dist/`, que é artefato gerado e não integra a mudança entregável.

## Auditoria de dependências

- `npm ls @biomejs/biome @types/node typescript --all`: árvore coerente; Biome 2.6.3, tipos Node 22.20.5 e TypeScript 5.9.3.
- `npm audit --omit=dev --json`: exit 1, com 3 achados atuais preexistentes na árvore de produção (`body-parser`, `ip-address`, `nodemailer`), nenhum crítico.
- `npm audit --json`: exit 1, adicionando o achado preexistente de desenvolvimento em `fast-uri` via AIOX/ECC; total de 4 pacotes afetados, nenhum crítico.
- `npm explain` confirmou que nenhum achado deriva de `@biomejs/biome` ou `@types/node`. Nenhum `npm audit fix` foi executado porque atualizar dependências de runtime/AIOX está fora do escopo da Story 0.0.

## Revisão manual

CodeRabbit está desabilitado em `.aiox-core/core-config.yaml`. A revisão manual confirmou escopo explícito, ausência de exclusões amplas sobre código mantido, comandos independentes, lockfile coerente, ausência de segredos nas mudanças e preservação dos limites operacionais. Esta evidência comprova apenas qualidade local; não comprova CI remoto, deploy, provedor ou operação real.

## Definition of Done

- [x] Requisitos funcionais e oito critérios de aceitação atendidos.
- [x] Configuração e documentação alinhadas às convenções e ao stack brownfield.
- [x] Gates positivos e negativos executados; regressão completa 68/68 aprovada.
- [x] Escopo e condições de erro verificados manualmente; fixtures removidas.
- [x] Tasks, decisões, File List, Completion Notes e Change Log preparados na story.
- [x] Build e lint aprovados; dependências novas justificadas e sem achado de auditoria próprio.
- [N/A] Novas APIs, modelos de dados, variáveis de ambiente, testes unitários permanentes e documentação de usuário — a story altera somente gates locais e usa fixtures temporárias por critério explícito.
- [N/A] CodeRabbit — integração desabilitada; revisão manual registrada.
- [x] O Developer Agent confirma que todos os itens aplicáveis foram tratados e a story está pronta para revisão de `@architect`.
