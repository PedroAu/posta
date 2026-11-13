# Story 0.0 — Gate arquitetural

- **Data/hora:** 2026-10-25T20:47:05-03:00
- **Story:** `docs/stories/0.0.story.md`
- **Status observado:** `InReview`
- **Quality gate:** `@architect`
- **Veredito:** **PASS**
- **Confiança:** alta para o escopo local inspecionado

## Decisão

A Story 0.0 atende aos oito critérios de aceitação e está apta a seguir para o QA formal. Os gates são independentes, reproduzíveis e bloqueantes para violações configuradas; o lint não foi esvaziado pelas exceções brownfield; o typecheck cobre exatamente o escopo TypeScript declarado; as novas dependências são de desenvolvimento, compatíveis e coerentes com o lockfile; os scripts anteriores foram preservados; e os hashes sustentam que runtime, infraestrutura, dados e gates operacionais não foram alterados.

Este PASS comprova configuração e execução local. Não comprova CI remoto, CodeRabbit, deploy, provedor ou operação real e não altera o status da story.

## Fontes revisadas

- `package.json` e `package-lock.json`;
- `biome.json` e `tsconfig.quality.json`;
- `tsconfig.json`;
- `docs/desenvolvimento.md`;
- `docs/stories/0.0.story.md`;
- `.ai/story-0.0-quality-gates-evidence-2026-10-25.md`;
- `.ai/decision-log-0.0.md` e `.ai/decision-logs-index.md`;
- validação e revalidação formal da Story 0.0;
- `.ai/debug-log.md`.

## Resultado por critério

| Critério | Resultado | Evidência arquitetural |
| --- | --- | --- |
| AC1 — lint independente e prova negativa | PASS | `npm run lint` chama apenas Biome sobre caminhos explícitos; execução atual verificou 39 arquivos e retornou 0. Fixture isolada com `debugger;` acionou `lint/suspicious/noDebugger` e retornou 1. |
| AC2 — escolha compatível e lock coerente | PASS | Biome `2.6.3` é `devDependency` fixada, suporta Node `>=14.21.3` e o projeto exige Node `>=22.13.0`. `npm ls` retornou 0, sem problemas; raiz do lockfile coincide com `package.json`. |
| AC3 — escopo sem exclusões amplas | PASS | O comando inclui `src`, `server`, `scripts`, `tests`, `vite.config.ts` e `playwright.config.ts`. As exclusões se limitam a dependências, build, dados, framework instalado, relatórios e diretórios gerados; nenhum arquivo mantido suportado pelo Biome é excluído individualmente. |
| AC4 — typecheck independente e negativo | PASS | `tsconfig.quality.json` herda `strict`, fixa `noEmit`, desativa incremental/composite e resolve 14 arquivos: 10 em `src`, 2 configurações e 2 E2E. Harness em memória produziu `TS2322` e exit 2, sem arquivo ou emissão. |
| AC5 — quatro gates positivos | PASS | Nova execução: lint 0; typecheck 0; testes 68/68; build 0. |
| AC6 — mudança limitada | PASS | Reconstruir `package.json` removendo somente `lint`, `typecheck`, `@biomejs/biome` e `@types/node` reproduz exatamente o hash baseline `57166d...a975`. Hashes de runtime, infraestrutura, ambiente e banco coincidem com o antes/depois documentado. |
| AC7 — isolamento e nenhuma mensagem externa | PASS | Provas negativas não deixaram fixture. A suíte registrou `externalSends: 0`, usou SQLite em memória no cenário de capacidade e adaptadores controlados; hash de `data/posta.sqlite` permaneceu igual. |
| AC8 — documentação precisa | PASS | `docs/desenvolvimento.md` registra comandos, versões, escopo, exclusões, limites e separa gates locais de CI/deploy/operação. |

## Lint: efetividade da linha de base

### Escopo observado

O comando efetivo é:

```text
biome lint src server scripts tests vite.config.ts playwright.config.ts
```

Ele processou 39 arquivos: 36 arquivos JS/TS nos diretórios, um CSS e duas configurações TypeScript na raiz. Não há glob de exclusão sobre `src/`, `server/`, `scripts/` ou `tests/`, nem supressão inline ou desativação global do linter.

As exclusões de `biome.json` são justificadas pelo tipo do artefato: `node_modules`, `dist`, `data`, `.aiox-core`, `test-results`, `playwright-report` e diretórios `generated`. `ignoreUnknown: true` faz o Biome ignorar formatos que ele não analisa; isso deixa sete fontes Python fora deste gate (além de dois bytecodes gerados em `__pycache__`), mas não esconde arquivos JS/TS/CSS e é compatível com o escopo Node/TypeScript/React declarado pela story.

### Exceções brownfield

A contagem foi reproduzida diretamente da configuração:

- 17 regras nomeadas em `off`;
- 39 salvaguardas nomeadas em `error`;
- preset recomendado ainda ativo para regras não sobrescritas.

As exceções não esvaziam o gate. A prova com `noDebugger`, uma das salvaguardas explícitas, retornou erro e exit 1. Uma prova adicional com variável não usada acionou `correctness/noUnusedVariables`, não listada entre as 39 regras explícitas, demonstrando que a linha de base recomendada continua ativa; essa regra é reportada como warning e não muda o exit code sem `--error-on-warnings`.

O contrato atual é, portanto, claro: as 39 regras elevadas a `error` bloqueiam; demais diagnósticos recomendados conservam a severidade fornecida pelo Biome; as 17 dívidas nomeadas ficam temporariamente fora do gate. Isso é uma adoção brownfield válida, não uma aprovação permanente dessas dívidas.

## Typecheck: cobertura declarada

O `tsconfig.quality.json` resolve e verifica:

- 10 arquivos `src/**/*.ts(x)`;
- `vite.config.ts`;
- `playwright.config.ts`;
- 2 arquivos `tests/e2e/**/*.ts`.

O resultado expandido confirma `strict: true`, `noEmit: true`, `incremental: false`, `composite: false` e tipos Node. Não invoca Vite e não inclui backend `.mjs`, testes `.mjs` ou Python; essa limitação corresponde ao AC4 e está documentada. O backend permanece coberto por lint e pela suíte Node, não por este typecheck.

## Dependências e lockfile

| Verificação | Resultado |
| --- | --- |
| `@biomejs/biome` | `2.6.3`, direta, dev-only, versão fixada, engine compatível |
| `@types/node` | `22.20.5`, direta, dev-only, versão fixada, compatível com Node 22 e com o peer opcional do Vite instalado |
| TypeScript efetivo | `5.9.3`, coerente com `^5.9.0` |
| Lockfile | versão 3; devDependencies da raiz iguais às do `package.json`; integridades presentes |
| Árvore instalada | `npm ls --depth=0` exit 0, sem dependências missing/invalid/extraneous reportadas |

Os achados de auditoria registrados foram corretamente separados da mudança:

- produção: `body-parser` via Express, `ip-address` via express-rate-limit e `nodemailer` direto;
- desenvolvimento: `fast-uri` via AJV de AIOX/ECC;
- nenhum caminho deriva de `@biomejs/biome` ou `@types/node`;
- esses pacotes já pertenciam à árvore anterior, portanto são dívida preexistente e não regressão da Story 0.0.

A evidência informa quatro pacotes afetados e nenhum crítico na consulta online executada pelo desenvolvimento. Por restrição deste gate, a consulta externa não foi repetida. `npm audit --offline` retornou zero achados, mas esse resultado depende do cache local e não substitui o snapshot online registrado; ele não foi usado para reclassificar ou encerrar a dívida.

## Preservação de escopo e hashes

| Alvo | Hash atual | Comparação com evidência |
| --- | --- | --- |
| `src/` + `server/` + `scripts/` + `tests/` | `7c971310880e6145dae7234db415c87eaf8a275e28d50346b414f49b6c552f4f` | igual ao antes/depois |
| `infra/` | `93fb27922e27b2a8d608590ab474b7ca4b7c961a1eb09c1dd27e7e8371f69456` | igual ao antes/depois |
| `data/posta.sqlite` | `b4a5305fd0f2f170785a572e0293c3a845a18b2ba96d50224646c6cfec9059d9` | igual ao antes/depois |
| `.env` | `2bc17a37199c3db2ffd694e8708232fe73f0bcf744be906d5bae60b12bb69d3f` | igual ao antes/depois |
| `.env.example` | `f986ff072b26164fec8f692f89788708e7e324587564b1cfc5c0e758e63f1333` | igual ao antes/depois |

O hash reconstruído do `package.json` sem as quatro adições da story é exatamente o baseline registrado. Isso confirma que os scripts `dev`, `build`, `start`, `test`, `test:e2e`, `verify:ui`, `ses:check` e `ses:confirm-subscription` e as dependências anteriores foram preservados. O build apenas regenerou `dist/`, artefato já excluído do escopo entregável.

## Execuções atuais

| Comando/check | Resultado atual |
| --- | --- |
| `npm run lint` | PASS — exit 0; 39 arquivos; nenhum fix |
| `npm run typecheck` | PASS — exit 0; sem emissão |
| `npm test` | PASS — exit 0; 68/68; `externalSends: 0` |
| `npm run build` | PASS — exit 0; `tsc -b` e Vite 7.3.7 |
| lint negativo `debugger` | PASS do harness — exit 1; `lint/suspicious/noDebugger` |
| typecheck negativo | PASS do harness — exit 2; `TS2322`; fonte virtual em memória |
| resíduos `.tmp-quality-negative-*` | nenhum encontrado após limpeza |

## Decision log e evidências

O decision log registra três decisões compatíveis com a implementação: Biome como pacote único, exceções brownfield nomeadas e tsconfig composto sem emissão. As alternativas e o rollback são proporcionais e não usam comando destrutivo. O log informa corretamente que foi materializado retroativamente; portanto, suas durações não são usadas como evidência de desempenho. As evidências atuais, hashes e resultados de comando são suficientes para o gate arquitetural.

## Recomendações não bloqueantes

1. Em uma story futura de segurança/dependências, persistir a saída JSON datada do `npm audit` junto com hash do lockfile, severidades, advisory IDs e decisão de tratamento; o resumo atual é coerente, mas não permite reproduzir offline as contagens da consulta online.
2. Registrar explicitamente em documentação futura que as sete fontes Python são desconhecidas pelo Biome; se elas passarem a receber mudanças frequentes, criar gate Python próprio em story separada, sem ampliar retroativamente o escopo da 0.0.
3. Revisar as 17 exceções por lotes em stories de dívida técnica. Remoção de exceção deve vir acompanhada da correção de runtime e de nova prova negativa/positiva.
4. Se o projeto quiser que todo diagnóstico recomendado bloqueie, avaliar `--error-on-warnings` somente após medir e tratar a linha de base; não mudar essa severidade silenciosamente.

## Limites do veredito

- Nenhuma consulta remota, alteração de dependência ou `npm audit fix` foi executado.
- Nenhum servidor, worker, provedor ou base operacional foi iniciado.
- Nenhum arquivo de runtime, dado, ambiente, infraestrutura, gate de envio, package/configuração ou story foi alterado por esta revisão.
- O status permanece `InReview`; a transição é responsabilidade do gate formal subsequente.

**Conclusão:** **PASS arquitetural.** Não há bloqueio arquitetural para o QA formal da Story 0.0.
