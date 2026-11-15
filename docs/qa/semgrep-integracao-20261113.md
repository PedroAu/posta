# Integração local das correções Semgrep — 13/11/2026

Esta manutenção incorpora ao diretório principal as correções preparadas em `codex/semgrep-remediacao`, preservando as alterações locais preexistentes. A revisão de cada um dos 21 alertas do commit remoto `d15e4ea` está em [semgrep-21-achados-20261112.md](semgrep-21-achados-20261112.md). A integração também traz os pré-requisitos do CI existentes nesse commit remoto que ainda não estavam no `main` local.

## Checklist

- [x] Mesclar as versões corrigidas da imagem Node, os hashes fixos das Actions, o tratamento explícito da tag GCM e o override restrito de `glob`.
- [x] Preservar o comando de build e a alteração do Dockerfile em andamento no diretório principal.
- [x] Instalar dependências em cópia isolada com Node 22.23.5 e executar lint, typecheck, testes Node, testes Python, build e validador AIOX.
- [x] Executar `actionlint`, `git diff --check` e nova varredura local Semgrep Community nas regras `p/github-actions` e `p/nodejs`.
- [x] Verificar identidade e tentar consulta somente leitura da versão de assinatura SNS com os perfis disponíveis.
- [ ] Concluir análise gerenciada dos arquivos integrados no GitHub; os achados remotos ainda refletem `d15e4ea`.
- [ ] Confirmar assinatura SNS e tratamento dos eventos pendentes antes de considerar a rejeição de SHA-1.
- [ ] Confirmar o alcance do alerta de `playwright-core` e os binários de navegador com o fornecedor e a análise gerenciada.
- [ ] Construir e exercitar a imagem Docker em ambiente adequado antes de considerar qualquer implantação.

## Arquivos desta manutenção

- `.github/workflows/ci.yml`, `.nvmrc`, `Dockerfile`, `package.json`, `package-lock.json`;
- `server/intake/envelope.mjs`, `tests/intake-envelope.test.mjs`;
- `scripts/prepare-esocial-campaign-drafts.mjs`, `tests/migrations.test.mjs` — pré-requisitos já publicados no remoto;
- `docs/qa/semgrep-21-achados-20261112.md`, `docs/qa/semgrep-integracao-20261113.md` e o registro complementar da Story 0.0.

## Resultado e limites

Na cópia de trabalho isolada: `npm ci`, lint, typecheck, build e `validate:port-denylist` passaram; a suíte Node teve 1.122 aprovados e 6 ignorados, e 202 testes Python passaram. O lint registrou quatro informações. `actionlint` e `git diff --check` passaram. Na varredura Community selecionada, não houve achados nem erros; ela não substitui as regras privadas e de dependências da varredura gerenciada.

O arquivo publicado no GitHub continua em `d15e4ea`. Não houve push, merge, deploy ou alteração do painel Semgrep. O GitHub ainda não analisou o estado integrado, e os alertas do painel não foram encerrados. O Docker daemon local estava indisponível; a imagem não foi construída nem executada. O Node 25 preexistente no computador não foi alterado; os testes usaram Node 22.23.5.

Para possibilitar uma verificação remota sem publicar o restante do trabalho local, foi preparado o commit local `65ba3ea` na worktree `codex/semgrep-remediacao`, baseado em `origin/main`. Ele contém as correções e o relatório original dos achados, não as alterações em andamento do diretório principal. Uma eventual análise de PR será limitada ao diff; os alertas de `main` dependem de nova análise após eventual integração remota. As dependências em `node_modules` do diretório principal não foram reinstaladas para evitar interferência no trabalho em andamento; a validação usou instalação limpa na cópia isolada.

A identidade AWS consultada pertence à conta esperada, mas `sns:GetTopicAttributes` para o tópico `posta-ses-events` foi negado tanto ao perfil `rhcursos-email-deployer` quanto ao perfil `rhcursos`. Não se inferiu o valor de `SignatureVersion`, e nenhuma mudança AWS foi feita.

Na verificação após os testes, os arquivos de `src`, `server`, `scripts` e `tests` da cópia coincidiam com os do diretório principal, assim como os arquivos de configuração integrados. O override muda a versão principal de uma dependência de desenvolvimento do AIOX; a comparação dos sete padrões do registro retornou resultados iguais, mas não substitui testes de todas as funcionalidades do framework.
