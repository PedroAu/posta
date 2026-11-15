# Revisão dos 21 achados do Semgrep — 12/11/2026

> **Integração local em 13/11/2026:** as correções candidatas foram mescladas ao diretório principal preservando as alterações locais existentes. A verificação desta integração e seus limites estão registrados em `semgrep-integracao-20261113.md`. Nenhum alerta gerenciado é considerado resolvido até análise dos arquivos integrados no GitHub.

Base examinada: commit `d15e4ead98870c9b6beb27f8027a26132d6d96f5` de `origin/main`, análise gerenciada 267844636. O diretório principal contém alterações concorrentes; esta revisão e as alterações associadas estão em uma worktree isolada. O painel Semgrep não foi alterado e seus alertas permanecem abertos até uma nova análise do código integrado.

## Código — 18 achados

| Ocorrência na base | Avaliação | Tratamento candidato |
|---|---|---|
| Dockerfile:1 | A imagem fixada contém Node 22.23.3, anterior à correção de CVE-2026-111497. Exploração depende de descompressão Brotli controlada por atacante. | Imagem de build fixada em Node 22.23.5 por digest verificado no registro oficial. |
| Dockerfile:10 | Mesma imagem vulnerável no estágio de runtime. | Imagem de runtime atualizada ao mesmo digest. |
| server/intake/envelope.mjs:62 | GCM sem `authTagLength` no construtor. A função já exige 16 bytes antes de verificar; portanto, a aceitação de tag curta apontada não foi reproduzida. | Defesa explícita no construtor e teste para comprimentos truncados; não altera o formato. |
| scripts/dynamo-local-http-fixture.mjs:97 | MD5 representa `MD5OfBody` no servidor SQS sintético, não autentica dados nem protege produção. | Preservado para compatibilidade da fixture; não é prova criptográfica. |
| server/ses-events.mjs:152 | RSA-SHA1 é aceito para assinatura SNS v1; SHA-1 é mais fraco. AWS suporta v1 e v2 e informa v1 como padrão de tópicos. | Pendente: verificar configuração real, migrar SNS para v2 e planejar drenagem/replay antes de recusar v1. Remover v1 agora pode perder eventos; nenhuma alteração AWS foi feita. |
| .github/workflows/ci.yml:50 | `actions/checkout@v4` usa tag mutável. | Fixado no commit `11d5960a326750d5838078e36cf38b85af677262`, observado no ref oficial v4. |
| .github/workflows/ci.yml:53 | `actions/setup-node@v4` usa tag mutável. | Fixado no commit `49933ea5288caeca8642d1e84afbd3f7d6820020`, observado no ref oficial v4. |
| .github/workflows/ci.yml:74 | `actions/checkout@v4` usa tag mutável. | Mesmo commit fixado. |
| .github/workflows/ci.yml:77 | `actions/setup-node@v4` usa tag mutável. | Mesmo commit fixado. |
| .github/workflows/ci.yml:98 | `actions/checkout@v4` usa tag mutável. | Mesmo commit fixado. |
| .github/workflows/ci.yml:101 | `actions/setup-node@v4` usa tag mutável. | Mesmo commit fixado. |
| .github/workflows/ci.yml:123 | `actions/checkout@v4` usa tag mutável. | Mesmo commit fixado. |
| .github/workflows/ci.yml:126 | `actions/setup-node@v4` usa tag mutável. | Mesmo commit fixado. |
| .github/workflows/ci.yml:145 | `actions/checkout@v4` usa tag mutável. | Mesmo commit fixado. |
| .github/workflows/ci.yml:146 | `actions/setup-node@v4` usa tag mutável. | Mesmo commit fixado. |
| .github/workflows/ci.yml:158 | `actions/checkout@v4` usa tag mutável. | Mesmo commit fixado. |
| .github/workflows/ci.yml:159 | `actions/setup-node@v4` usa tag mutável. | Mesmo commit fixado. |
| scripts/posta-supervisor-bootstrap.py:89 | `exec` executa módulo em caminho fixo, aberto por descritores com checagens de propriedade, permissões e metadados. Sob a fronteira documentada, diretórios protegidos e administrador são confiáveis. | Preservado; essas checagens não são assinatura criptográfica nem excluem mutação por root, explicitamente fora da fronteira. |

## Dependências — 3 achados

| Ocorrência | Avaliação | Tratamento candidato |
|---|---|---|
| package-lock.json:5393 — `playwright-core@1.64.0` | O painel agrupa este achado sob o nome `@cloudflare/workerd-darwin-64`, mas o detalhe identifica `playwright-core`. A ferramenta o marca sempre alcançável, sem análise de uso. É dependência de desenvolvimento e chama `node:zlib.createBrotliDecompress`; o risco dessa chamada depende do Node que a executa e de conteúdo Brotli controlado por atacante. | Node da imagem atualizado; requisitos de Node e `.nvmrc` indicam versões corrigidas. Não há evidência aqui de que mudar a versão JavaScript de Playwright corrija o alerta do scanner ou todas as bibliotecas nativas de navegadores. A instalação local preexistente Node 25 não foi alterada. |
| package-lock.json:3841 — `glob@10.5.0`, CVE-2026-118773 | Dependência transitiva de desenvolvimento do AIOX; o cenário exige padrões ou árvore influenciáveis por atacante e dependência de cancelamento para limitar a varredura. Alcance em produção não demonstrado. | Override limitado a `@aiox-squads/core` para `glob@14.0.6` (correção upstream a partir de 14.0.2). Compatibilidade precisa ser testada nas funções AIOX usadas. |
| package-lock.json:5043 — `minimatch@9.0.9`, CVE-2026-118764 | Dependência de `glob`, com amplificação de padrões controlados por atacante; alcance em produção não demonstrado. | O novo `glob` resolve `minimatch@11.0.8`, posterior à correção 11.0.1. A troca de major é uma mudança de compatibilidade e deve ser acompanhada nos usos do framework. |

## Limites e validação

- O digest original foi identificado no Docker Hub como Node 22.23.3; o novo digest resolve Node 22.23.5. O Docker daemon local estava indisponível, portanto a imagem não foi construída nem executada.
- O CI foi fixado em Node 22.23.5, e `.nvmrc` e `engines` orientam versões corrigidas, mas `engines` não impede por si só uma instalação com npm sem `engine-strict` e não atualiza o Node já instalado ou a produção. A máquina foi observada com Node 25.8.1; não foi modificada nesta revisão.
- A comparação de `glob` 10 e 14 para os sete padrões de inventário do registro AIOX retornou listas iguais; isso não demonstra compatibilidade integral de todos os comandos AIOX.
- O scanner apontou CVE próprio de Playwright sem versão corrigida comprovada nesta revisão. A atualização do runtime não prova correção de quaisquer binários de navegador. O alerta permanece pendente de verificação junto ao fornecedor e do próximo scan.
- A suíte Node em Node 22 passou 1.020 testes, com 6 ignorados; 138 testes Python passaram. Lint, typecheck, build, denylist AIOX e `actionlint` passaram. `npm audit` retornou zero alertas na consulta efetuada, o que não invalida os achados de outras bases.
- A sessão AWS do perfil `rhcursos-email-deployer` estava expirada; nenhuma consulta ao tópico foi concluída. A versão de assinatura em produção segue desconhecida.
- O CodeRabbit pediu confirmação do lockfile do override: `npm ci` e `npm ls` confirmaram `@aiox-squads/core → glob@14.0.6 → minimatch@11.0.8`. A revisão seguinte terminou sem achados.
- O Semgrep Community com `p/github-actions` e `p/nodejs`, executado localmente com métricas desativadas, não retornou achados nem erros. É uma verificação limitada às regras Community selecionadas, não um novo scan das regras gerenciadas que originaram os 21 alertas. O passo de resumo do CI passou a receber os resultados por variáveis de ambiente para permitir a análise estática; o caso de sucesso e os seis casos de falha foram exercitados.
- A produção continua fechada para envio e recuperação conforme `docs/estado-do-projeto.md`. Alterações aqui não foram implantadas e não comprovam o estado da imagem ou dos processos em execução.

Fontes: [Node.js — releases de segurança de outubro](https://nodejs.org/en/blog/vulnerability/october-2026-security-releases), [Node.js — releases de segurança de novembro](https://nodejs.org/en/blog/vulnerability/november-2026-security-releases), [advisory glob](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4), [advisory minimatch](https://github.com/advisories/GHSA-g3hv-75wg-m249), [AWS SNS — versões de assinatura](https://docs.aws.amazon.com/sns/latest/dg/sns-verify-signature-of-message-configure-message-signature.html).
