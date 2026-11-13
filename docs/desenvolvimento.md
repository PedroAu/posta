# Desenvolvimento e manutenção

Convenções adotadas nesta revisão documental de 19/10/2026. Descrevem o fluxo a seguir; não afirmam Git, CI ou migrações já implementados. Veja [estado do projeto](estado-do-projeto.md) e [arquitetura](brownfield-architecture.md).

## Preparar ambiente local

Use Node 22.13+ e npm, conforme `package.json`. Instale com `npm ci`; copie `.env.example` para `.env` somente se este não existir e revise a configuração. Mantenha `SEND_ENABLED=false` e `TEST_SEND_ENABLED=false`, use banco separado em `data/` e dados fictícios. `npm run dev` abre frontend em `127.0.0.1:4310` e API em `127.0.0.1:4311`.

Não executar testes de UI contra produção. As capturas E2E agora usam `test-results/ui-evidence/` (ou `POSTA_E2E_EVIDENCE_DIR`), preservando evidências históricas. Os testes de fila e contato usam banco temporário/em memória e transportes simulados. Playwright usa a porta local 4310 e exige servidor já ativo; não inicia automaticamente uma instância isolada. Confira o banco antes de testar. `npm start` usa modo produção e serve `dist` na porta da API, bloqueando demo/cadastro; build não inicia servidor.

`npm run test:e2e:isolated` executa separadamente os cenários de interface de aprovação, consentimento, agendamento e reconciliação com Express local e SQLite em memória. Cada cenário mantém envios desativados e não precisa do servidor da porta 4310. A aprovação nesses ensaios não comprova envio, autoridade ou infraestrutura de produção.

## Convenções de alteração

- Backend em ESM `.mjs`, frontend em TypeScript/React. Preserve a formatação existente (dois espaços, aspas duplas, ponto e vírgula); limite formatação aos arquivos alterados.
- `camelCase` em funções/variáveis, `PascalCase` em componentes/tipos; preserve campos SQL existentes em `snake_case`. Não renomear contratos sem atualizar cliente e testes.
- Valide entrada com Zod no limite HTTP. Mantenha regras de conteúdo em `server/domain.mjs`, CSV em `server/contact-import.mjs`, transporte em `server/provider.mjs` e assinatura/eventos em `server/ses-events.mjs`.
- Toda leitura/escrita privada precisa do tenant autenticado; IDs fornecidos pelo cliente não autorizam acesso. Preserve transações e consultas parametrizadas.
- Renderize email no servidor, com escape de texto e URLs HTTP(S). Não confiar no HTML produzido pelo cliente.
- Preserve supressões ao excluir/reimportar, a separação local/real e a ausência de retentativa automática para resultado incerto. Há somente um worker por banco.
- Não colocar segredos, banco, contatos, tokens de sessão/descadastro ou arquivos de ambiente em código, imagens, logs compartilhados ou commits. Evidência sem chave ainda pode ser privada.

Há gates locais separados de lint e typecheck. `npm run lint` executa o Biome somente nos diretórios mantidos e nas configurações JS/TS; `npm run typecheck` executa TypeScript sem emissão sobre frontend, configurações TypeScript e E2E. O `npm run build` continua executando TypeScript e Vite. Prettier permanece disponível, mas não é usado como substituto de análise semântica nem há afirmação de CI remoto.

### Gates locais de qualidade

Execute cada gate de forma independente:

```bash
npm run lint
npm run typecheck
npm test
npm run build
```

O lint usa `@biomejs/biome` 2.6.3, fixado como `devDependency`. A escolha foi feita após inventariar o brownfield: o Biome lê ESM `.mjs`, TypeScript/TSX e JSX/React com um único pacote e sem exigir parser ou plugins adicionais. ESLint 10 com `@eslint/js` e `typescript-eslint` 8.72 foi a alternativa completa considerada, mas exigiria três pacotes e uma composição maior de configuração; Prettier 3.9.10 já existia, porém formatação não substitui lint.

O gate cobre `src/`, `server/`, `scripts/`, `tests/`, `vite.config.ts` e `playwright.config.ts`. `node_modules/` é ignorado pela ferramenta e também está excluído explicitamente; `dist/`, `data/`, `.aiox-core/`, `test-results/`, `playwright-report/` e qualquer diretório `generated/` são excluídos por serem dependências, builds, dados operacionais, framework instalado ou artefatos gerados. A linha de base parte do preset recomendado, mantém 39 salvaguardas explícitas de correção/segurança/construções suspeitas e registra 17 exceções nomeadas para dívida brownfield que exigiria alteração de runtime. Não há exclusão de arquivo mantido, `ignore` inline nem desabilitação global do linter.

O typecheck adicional usa `tsconfig.quality.json`, estende a configuração estrita existente, fixa `noEmit` e cobre `src/**/*.ts(x)`, `vite.config.ts`, `playwright.config.ts` e `tests/e2e/**/*.ts`. `@types/node` 22.20.5, também fixado como `devDependency`, fornece os tipos do runtime mínimo suportado pelo projeto aos testes E2E; o comando não invoca Vite nem produz build.

## Fluxo de trabalho e revisão

1. Registre o problema, escopo e critérios de aceitação. Confira instruções locais e alterações de outros trabalhos antes de editar.
2. Faça a menor mudança que atende ao escopo. Quando houver Git privado configurado, use branch específica, commits delimitados e revisão; neste diretório, mantenha inventário dos arquivos e uma cópia identificada antes de mudanças extensas. A criação/publicação de repositório é uma entrega separada.
3. Revise comportamento, escopo de tenant, erros, dados sensíveis, compatibilidade e efeitos na fila. Mudanças de esquema exigem plano de migração, backup, teste e retorno; `CREATE TABLE IF NOT EXISTS` não implementa evolução/downgrade de esquema.
4. Execute verificações proporcionais da tabela abaixo, registre comandos, data, resultado e limitações. Não reutilize um PASS antigo como resultado da nova mudança.
5. Atualize documentação/evidências afetadas e prepare artefato revisável. Publicar, migrar dados e habilitar envio são ações distintas; use a autorização do escopo correspondente.

## Migrações de banco

Mudanças de schema usam o catálogo em `server/migrations/` e a CLI `npm run db:migrate`. O caminho do banco é sempre explícito; `status` e `preflight` são somente leitura, enquanto `up` e `down` exigem backup consistente e manifesto verificável antes da transação. Veja [Migrações SQLite e preflight](migracoes.md) para os comandos, a matriz de compatibilidade e os limites de rollback.

## Verificação por tipo de mudança

| Mudança | Verificação mínima pertinente |
|---|---|
| Somente documentação | Links locais, comandos/contratos contra código, datas, limites e revisão semântica; sem necessidade de build/testes da aplicação |
| API, domínio, CSV, DB, fila | `npm test` e `npm run build`; cenário de regressão relevante, com dados fictícios |
| Interface | Build, cenários afetados de `npm run test:e2e`, conferência visual/teclado; `npm run verify:ui` quando pertinente |
| Provedor/eventos | Testes existentes SES/SNS e caso alterado com adaptadores controlados; teste externo somente se autorizado separadamente |
| Dependências | Build, testes afetados e `npm audit --omit=dev`/`npm audit`; estes consultam a rede e não corrigem automaticamente |
| Infraestrutura | Revisão do template, `cfn-lint`/guard se disponíveis, compatibilidade, custos e recuperação; validação local não autoriza deploy |

`scripts/validate-aws-infra.py` escreve arquivos históricos fixos e data `2026-10-13`; revise/adapte o destino e a data antes de usá-lo como evidência de uma nova execução. Não sobrescreva relatórios antigos silenciosamente. Scripts administrativos e `prepare-client-history.py` não são testes genéricos; têm contexto/dados próprios.

## Preparar uma release

Registre identificador, data, arquivos, hash SHA-256 do pacote, versões, configuração esperada, resultados, migração (se houver) e plano de retorno. Exclua `.env`, `production.env`, `data/` e evidências privadas do pacote. A [implantação AWS](aws-implantacao.md) descreve a topologia; o [guia de recuperação](recuperacao-e-incidentes.md) descreve retorno/backup.

No ambiente autorizado, confira snapshot de fila e backup, publique uma única instância, valide healthcheck/login e comportamento alterado e mantenha bloqueios de envio conforme a autorização. Registre hash publicado e resultado. Não afirmar que o código local está publicado só porque o build passou.

## Documentação por tipo de mudança

| Alteração | Atualizar |
|---|---|
| Rotas, schemas, status ou erros | [API](api.md), tipos do cliente e testes pertinentes |
| Arquitetura, dependências estruturais, persistência | [Arquitetura](brownfield-architecture.md), decisão e motivação no registro da mudança |
| Fluxo do operador | [Operação](operacao.md) e critérios do [piloto](piloto-rh-cursos.md) |
| Backup, caminhos, serviços, deploy | [Recuperação](recuperacao-e-incidentes.md) e [implantação](aws-implantacao.md) |
| Campos pessoais, retenção, exportação, acesso | [Governança de dados](governanca-de-dados.md) |
| Resultado de teste/deploy/importação ou pendência resolvida | Nova evidência datada e [estado consolidado](estado-do-projeto.md) |
| Novo guia ou troca de documento responsável | [Índice](README.md) e links de entrada |

Uma decisão estrutural nova deve registrar contexto, alternativas, decisão, consequências e validação. As decisões existentes estão na arquitetura; não inventar aprovações retroativas. Use ADR dedicado quando houver uma decisão concreta que justifique esse artefato.

Relatórios de auditoria são históricos: preserve nota/contagens, acrescente atualização com evidência e faça nova avaliação antes de afirmar que o achado foi resolvido. Separe datas de redação, execução de teste e observação da produção.
