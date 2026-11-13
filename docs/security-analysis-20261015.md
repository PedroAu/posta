# Análise de segurança — Posta

> Relatório histórico de 15/10/2026. Em 19/10 foram adicionados [guia de desenvolvimento](desenvolvimento.md), [contrato HTTP](api.md), [operação](operacao.md), [recuperação](recuperacao-e-incidentes.md) e [governança de dados](governanca-de-dados.md). Isso atende parte das lacunas documentais, mas não implementa controles nem recalcula este parecer. Notas, achados e testes abaixo permanecem os da execução original. [Estado consolidado](estado-do-projeto.md).

> Data: 15/10/2026  
> Escopo: código local, dependências, testes e infraestrutura declarada  
> Contexto: piloto proprietário da RH Cursos  
> Método: AIOX Architect Checklist + ECC Security Review

## Parecer

A Posta apresenta **risco moderado para o piloto de um único proprietário**, mantendo cadastro público e campanhas em massa desabilitados. A arquitetura tem bons controles no caminho de envio e na borda AWS. Ela ainda apresenta **risco alto para receber dados de outras empresas** e não deve ser tratada como SaaS pronto.

Não foi identificada vulnerabilidade crítica evidente, segredo estático, chave AWS, chave privada, SQL concatenado ou dependência de produção com advisory conhecido nesta revisão. Isso representa uma análise local e testes automatizados, não um pentest nem uma validação ao vivo da AWS.

Resultado da seção 6 do checklist:

- 14 controles aprovados;
- 3 controles parciais;
- 2 controles reprovados;
- 1 controle não aplicável ao piloto proprietário;
- 73,7% de aprovação estrita entre itens aplicáveis.

## Controles comprovados

| Área | Controle | Evidência |
| --- | --- | --- |
| Segredos | `.env` ignorado, excluído do build e com modo local `0600`; nenhuma chave estática encontrada | `.gitignore`, `.dockerignore`, scan local |
| Senhas | Scrypt com salt aleatório e comparação em tempo constante | `server/app.mjs:138` |
| Sessão | Token aleatório de 256 bits; cookie HttpOnly, SameSite Strict e Secure em HTTPS | `server/app.mjs:106` |
| Autenticação | Mensagem de login não diferencia email inexistente de senha incorreta | `server/app.mjs:211` |
| Autorização | Middleware autenticado e consultas escopadas por tenant | `server/app.mjs:122`, `server/db.mjs` |
| SQL | Queries parametrizadas; nenhum SQL interpolado detectado | `server/app.mjs`, `server/db.mjs` |
| Entradas | Zod, limites de tamanho, enumerações e parser CSV com limite de 15 mil linhas | `server/domain.mjs`, `server/app.mjs:301` |
| XSS | Renderer escapa texto e restringe URLs a HTTP(S); cliente não usa `dangerouslySetInnerHTML` | `server/domain.mjs:35` |
| CSRF | Cookie Strict e bloqueio de Origin divergente em operações mutáveis | `server/app.mjs:67` |
| Headers | Helmet, CSP e remoção de `X-Powered-By` | `server/app.mjs:38` |
| Rate limit | Limite geral na API, limite mais restrito em autenticação e webhook | `server/app.mjs:52`, `server/app.mjs:61`, `server/app.mjs:902` |
| SES | Remetente fixo, proprietário autorizado, produção/identidade/quota/SNS como gates | `server/provider.mjs`, `server/app.mjs:513` |
| SNS | RSA v1/v2, tópico permitido, hostname regional, HTTPS, tamanho, timestamp e deduplicação | `server/ses-events.mjs` |
| Descadastro | Token por destinatário com 256 bits e supressão durável | `server/app.mjs:847`, `server/db.mjs:72` |
| Erros | Respostas internas são genéricas; stack e detalhes AWS não são devolvidos | `server/app.mjs:1091` |
| Container | Usuário sem root, filesystem read-only, capabilities removidas e `no-new-privileges` | `Dockerfile`, `infra/aws/compose.yaml` |
| AWS | IMDSv2, EBS criptografado, S3 privado/criptografado, SSM e role temporária | `infra/aws/posta-host.json` |
| Rede | Origem aceita HTTP/HTTPS somente das faixas Cloudflare declaradas; não há SSH público | `infra/aws/posta-host.json` |
| Backup | SQLite consistente com WAL, `integrity_check`, arquivo privado e S3 criptografado | `scripts/backup-sqlite.py`, CloudFormation |
| Testes | Auth, tenant, XSS, SES, SNS, supressão, origem e produção fechada possuem cobertura | `tests/platform.test.mjs`, `tests/ses-events.test.mjs` |

## Achados prioritários

### Alto — bloqueiam comercialização

#### SEC-01 — Identidade e administração incompletas

Não existem MFA, recuperação de senha, verificação de email, papéis, convites, revogação de todas as sessões ou auditoria administrativa. Todos os usuários autenticados do tenant teriam o mesmo poder operacional.

**Risco:** comprometimento de uma senha permite acessar contatos, alterar remetente/configuração e preparar envios. Para equipes, não existe separação entre criação, aprovação e administração.

**Correção necessária:** implementar MFA para proprietários, recuperação com token de uso único, verificação de email, RBAC, convites, revogação de sessões e log imutável das ações sensíveis.

#### SEC-02 — Isolamento multiempresa depende somente do código

SQLite não possui política de acesso por linha. O escopo por tenant está nas queries e possui testes, mas uma rota futura que omita o filtro pode expor dados. SES, SMTP e remetente também são configurações globais do servidor.

**Risco:** acesso cruzado a contatos/campanhas ou uso da identidade de envio de outra empresa.

**Correção necessária:** para o primeiro cliente externo, usar ambiente, banco, role, domínio e backup dedicados. Para SaaS compartilhado, migrar para PostgreSQL com defesa no banco, configuração por tenant e testes negativos para cada recurso.

#### SEC-03 — Auditoria, detecção e resposta a incidentes ausentes

Existem logs operacionais locais, mas não há log de quem exportou dados, alterou configurações ou autorizou campanhas. Também não há centralização, alertas, política de incidente ou monitoração de eventos anormais.

**Risco:** abuso ou comprometimento pode passar despercebido e não haver evidência suficiente para reconstruir o ocorrido.

**Correção necessária:** criar eventos de auditoria, logs centralizados, alertas de login, mudança de remetente, exportação, pico de falhas, complaints, fila, disco e custo. Definir runbook e responsáveis por incidente.

#### SEC-04 — Retenção e direitos dos titulares não implementados

Há supressão durável e retenção de backup, mas não há política técnica completa para expiração de sessões, jobs, campanhas, contatos, eventos, logs e cópias de backup. Não existe fluxo de exportação/exclusão auditado para titulares ou clientes.

**Risco:** armazenamento excessivo, resposta incompleta a solicitações e exposição maior em caso de incidente.

**Correção necessária:** aprovar uma matriz de retenção, implementar expurgo verificável, preservar somente a informação mínima de supressão e registrar exportação/exclusão. Validar contratos e transferência internacional antes de dados de terceiros.

### Médio — corrigir no hardening do piloto

#### SEC-05 — Arquivo SQLite local legível por outros usuários do computador

`data/posta.sqlite` está com modo `0644` e o diretório local `data/` com `0755`. O banco contém hashes de senha, tokens de sessão, contatos, campanhas e tokens de descadastro. Na EC2, `/opt/posta/data` é criado como `0700`, o que reduz a exposição do arquivo `0644`, mas a aplicação deve impor proteção no próprio arquivo.

**Correção recomendada:** criar diretório como `0700`, aplicar `0600` ao banco, WAL e SHM e falhar com aviso quando permissões estiverem abertas. Corrigir também o arquivo local atual.

#### SEC-06 — Tokens de sessão ficam em texto puro no banco por sete dias

O token é forte e o cookie é seguro, porém o valor completo é armazenado na tabela `sessions`. Uma cópia do banco permite reutilizá-lo até a expiração. Não há expiração por inatividade, limpeza periódica ou comando para revogar todas as sessões.

**Correção recomendada:** armazenar hash do token, rotacionar no login e em operações sensíveis, reduzir/parametrizar a duração, limpar sessões expiradas e oferecer revogação global.

#### SEC-07 — Proteção CSRF depende de SameSite e de `Origin` quando presente

O servidor rejeita origem divergente, mas permite requisição mutável sem o cabeçalho `Origin`. Navegadores modernos e SameSite Strict mitigam o fluxo comum; o controle não é explícito para clientes futuros, proxies ou integrações.

**Correção recomendada:** exigir origem válida em requisições de navegador e adotar token CSRF para operações sensíveis. Manter exceções públicas separadas para descadastro e SNS.

#### SEC-08 — Rate limit precisa ser validado atrás de Cloudflare e Caddy

Os limites são baseados no IP percebido pelo Express com `TRUST_PROXY=1`. É necessário comprovar que o endereço usado é o cliente correto nessa cadeia e que cabeçalhos não podem ser forjados. Não existem limites por usuário/tenant para importação, diagnóstico e envio.

**Correção recomendada:** testar `req.ip` no ambiente publicado, confiar somente na cadeia real de proxies e adicionar limites por conta às operações caras e sensíveis.

#### SEC-09 — Cadeia de desenvolvimento possui cinco advisories altos

`npm audit` completo registra cinco alertas altos em `@aiox-squads/core` e dependências transitivas `chokidar`, `fast-glob`, `micromatch` e `braces`. Não há correção disponível para a dependência direta nesta versão. `npm audit --omit=dev` permanece limpo e o Docker executa `npm prune --omit=dev`, portanto esses pacotes não entram no runtime publicado.

**Correção recomendada:** não executar ferramentas AIOX sobre arquivos não confiáveis, acompanhar atualização do pacote, manter a árvore fora da imagem final e tratar qualquer uso em CI como código privilegiado.

#### SEC-10 — Processo de atualização e supply chain incompleto

O Node está fixado por digest, mas Caddy usa `caddy:2-alpine`. Não existem Git/CI, SBOM, inventário de licenças, atualização automática ou assinatura criptográfica de releases. Houve verificação manual SHA-256 do pacote na implantação; isso não equivale a assinatura nem a uma cadeia automatizada de proveniência.

**Correção recomendada:** fixar Caddy por digest, gerar SBOM, registrar hashes, verificar lockfile em CI, automatizar audit/SAST e definir janela de atualização.

### Baixo — dívida controlável

#### SEC-11 — CSP permite estilos inline

A diretiva `style-src` contém `'unsafe-inline'`, necessária ao desenho atual. Scripts continuam restritos por `default-src 'self'`, e conteúdo do email é escapado.

**Melhoria:** migrar estilos da aplicação para classes/nonce e reduzir a exceção quando isso não quebrar o editor e a prévia.

#### SEC-12 — Evidências operacionais exigem armazenamento privado

`docs/evidence/` contém screenshots, IDs de conta/recursos e resultados operacionais. O scan não encontrou chave AWS, chave privada ou JWT, mas esse material não deve ser publicado junto com código aberto.

**Melhoria:** manter o repositório privado, classificar evidências, remover dados pessoais desnecessários e separar evidência pública de registro operacional.

#### SEC-13 — Faixas Cloudflare e imagens precisam de manutenção

O security group contém uma lista estática de faixas IPv4 da Cloudflare, e imagens de campanha podem apontar para hosts externos. Mudanças nas faixas podem causar indisponibilidade; imagens externas podem revelar IP e user-agent de quem abre a mensagem.

**Melhoria:** automatizar revisão das faixas e definir política de imagens, privacidade e tracking antes de relatórios reais.

## Dependências e varreduras

| Verificação | Resultado |
| --- | --- |
| `npm audit --omit=dev` | 0 vulnerabilidades conhecidas |
| `npm audit` completo | 5 altas, todas na árvore AIOX de desenvolvimento |
| Chaves AWS `AKIA...` | Nenhuma encontrada em código/infra/testes/evidências |
| Chaves privadas | Nenhuma encontrada |
| JWT aparente em evidências | Nenhum encontrado |
| SQL com interpolação de template | Nenhum encontrado |
| Segredos literais no código | Apenas fixtures de teste detectadas |
| Build | Aprovado |
| Testes backend | 42/42 aprovados |

Uma varredura por padrões não substitui análise de histórico Git, porque este diretório ainda não é um repositório, nem substitui SAST, DAST ou pentest.

## Plano de correção recomendado

### Etapa 1 — Hardening do piloto

1. Forçar `0700` no diretório de dados e `0600` em SQLite/WAL/SHM.
2. Armazenar hash de sessão, limpar sessões expiradas e permitir revogação global.
3. Validar proxy/IP e adicionar limites por usuário às operações sensíveis.
4. Tornar a checagem CSRF explícita para rotas privadas mutáveis.
5. Fixar a imagem Caddy e criar verificação automatizada de dependências.
6. Centralizar logs e alertar login, fila parada, falha de backup, disco, bounce e complaint.

### Etapa 2 — Antes de qualquer empresa externa

1. MFA, recuperação, verificação de email, RBAC, convites e auditoria.
2. Ambiente dedicado por empresa, incluindo banco, role, backup e remetente.
3. Matriz de retenção, expurgo e fluxos de direitos dos titulares.
4. Teste de autorização cruzada para toda rota e recurso.
5. Revisão externa de segurança e ensaio de resposta/restauração.

### Etapa 3 — Antes de SaaS compartilhado

1. PostgreSQL gerenciado com defesa por tenant no banco.
2. Fila e workers separados, quotas e isolamento de remetente por organização.
3. Gestão central de segredos, observabilidade, WAF e proteção contra abuso.
4. SAST, DAST, scan de containers, SBOM e gates de release.
5. Programa contínuo de patches, incidentes, backup e recuperação.

## Gate atual

- **Continuar o piloto proprietário:** permitido com risco moderado e `SEND_ENABLED=false` até autorização específica.
- **Cadastrar equipe ou empresa externa:** bloqueado por SEC-01 a SEC-04.
- **Abrir cadastro público ou vender como SaaS:** bloqueado por identidade, isolamento, governança, observabilidade e arquitetura de dados/fila.

## Limites

Esta análise não consultou o estado ao vivo da AWS, Cloudflare ou do host publicado. Não realizou exploração, fuzzing, análise dinâmica externa, teste de senha, envio de email ou modificação de produção.

