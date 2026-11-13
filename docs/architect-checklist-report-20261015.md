# Validação de arquitetura — Posta

> Relatório histórico de 15/10/2026. Em 19/10 foram adicionados [guia de desenvolvimento](desenvolvimento.md), [contrato HTTP](api.md), [operação](operacao.md), [recuperação](recuperacao-e-incidentes.md) e [governança de dados](governanca-de-dados.md). Isso atende parte das lacunas documentais, mas não implementa controles nem recalcula este parecer. Notas, achados e testes abaixo permanecem os da execução original. [Estado consolidado](estado-do-projeto.md).

> Checklist: `architect-checklist` do AIOX 5.4.1  
> Execução: 15/10/2026  
> Modo: completo/autônomo  
> Projeto: full-stack, piloto proprietário da RH Cursos  
> Avaliador: Aria / Codex

## Resumo executivo

A arquitetura apresenta **prontidão média para continuar o piloto proprietário** e **prontidão baixa para comercialização ou SaaS compartilhado**. O desenho atual é coerente para uma operação pequena, com bons controles no caminho crítico de envio: autenticação por sessão, escopo de organização, consentimento, supressões, gates SES, assinatura SNS, backup consistente e infraestrutura declarada.

O checklist encontrou **85 itens aprovados, 77 parciais, 30 reprovados e 3 não aplicáveis**, em 195 itens. A aprovação estrita é de **44,3% dos 192 itens aplicáveis**. Considerando itens parciais com metade do peso, a cobertura arquitetural é de **64,3%**. Um item parcial representa uma solução existente ou documentada que ainda não cobre toda a exigência.

Os cinco riscos principais são:

1. **Ausência de controle de versão e CI/CD:** não há trilha confiável de mudança, revisão, rollback ou validação automática por release.
2. **Identidade insuficiente para terceiros:** não existem MFA, recuperação de senha, verificação de email, papéis, convites ou auditoria administrativa.
3. **API, worker e SQLite síncrono no mesmo processo:** importações e processamento podem afetar requisições, e a topologia não permite escala horizontal segura.
4. **Observabilidade reativa:** faltam métricas operacionais, alertas, tracing e monitoramento de fila, disco, custo e saúde do envio.
5. **Governança de dados incompleta:** retenção, expurgo, trilhas de acesso e controles técnicos de LGPD ainda não foram implementados.

## Artefatos avaliados

Os nomes padrão `docs/architecture.md`, `docs/prd.md` e `docs/frontend-architecture.md` não existem. Foram usados equivalentes e evidências primárias:

- `docs/brownfield-architecture.md` — arquitetura consolidada e inventário atual;
- `docs/PRODUCT-BRIEF.md` — requisitos comerciais, riscos e caminhos de evolução;
- `README.md` e `docs/piloto-rh-cursos.md` — escopo e operação do piloto;
- `server/`, `src/`, `tests/`, `infra/aws/` e `scripts/` — implementação real;
- `docs/evidence/aws-deployment-current.json` — snapshot operacional mais recente;
- `package.json`, `package-lock.json`, `tsconfig.json` e `vite.config.ts` — stack e build.

Validação executada nesta revisão:

- `npm test`: **42/42 aprovados**;
- `npm run build`: **aprovado**;
- `npm audit --omit=dev`: **0 vulnerabilidades conhecidas** na árvore de produção;
- nenhum envio, alteração de infraestrutura ou consulta ao ambiente AWS foi realizado.

## Resultado por seção

| Seção | ✅ | ⚠️ | ❌ | N/A | Aprovação estrita |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1. Alinhamento de requisitos | 5 | 8 | 2 | 0 | 33,3% |
| 2. Fundamentos de arquitetura | 8 | 9 | 3 | 0 | 40,0% |
| 3. Stack e decisões técnicas | 10 | 10 | 0 | 0 | 50,0% |
| 4. Frontend | 11 | 10 | 9 | 0 | 36,7% |
| 5. Resiliência e operação | 7 | 9 | 3 | 1 | 36,8% |
| 6. Segurança e conformidade | 14 | 3 | 2 | 1 | 73,7% |
| 7. Orientação de implementação | 10 | 10 | 5 | 0 | 40,0% |
| 8. Dependências e integrações | 8 | 4 | 2 | 1 | 57,1% |
| 9. Adequação para agentes de IA | 10 | 7 | 3 | 0 | 50,0% |
| 10. Acessibilidade | 2 | 7 | 1 | 0 | 20,0% |
| **Total** | **85** | **77** | **30** | **3** | **44,3%** |

Legenda: ✅ aprovado; ⚠️ parcial; ❌ reprovado; N/A não aplicável ao piloto atual.

## 1. Alinhamento de requisitos

### 1.1 Cobertura funcional

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ⚠️ | A arquitetura suporta todos os requisitos funcionais | Cobre o piloto; cobrança, automações reais e recursos comerciais do Product Brief são evolução futura. |
| ❌ | Abordagens para todos os épicos e stories | O projeto não possui PRD formal, épicos nem `docs/stories/`. |
| ⚠️ | Casos extremos e desempenho | Há teste sintético de 15 mil contatos e tratamento de falha ambígua, sem teste real de volume/concor­rência. |
| ✅ | Integrações necessárias | SES, SNS, Cloudflare, S3, KMS e SMTP alternativo estão identificados. |
| ✅ | Jornadas do usuário | Contato → segmento → campanha → revisão → simulação/teste → feedback está descrito e implementado. |

### 1.2 Requisitos não funcionais

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ⚠️ | Desempenho com soluções específicas | Existem limites e teste sintético, mas faltam SLOs e carga no worker/host. |
| ⚠️ | Escalabilidade documentada | O caminho para PostgreSQL, fila e worker separados existe; ainda não há desenho executável. |
| ⚠️ | Segurança com controles correspondentes | O piloto possui controles concretos, enquanto os requisitos comerciais permanecem pendentes. |
| ⚠️ | Confiabilidade e resiliência | Backup e não retentativa ambígua existem; recuperação e failover são manuais. |
| ⚠️ | Conformidade implementada | A LGPD é analisada no Product Brief, sem retenção, expurgo, auditoria ou fluxo de titulares implementados. |

### 1.3 Restrições técnicas

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ⚠️ | Restrições do produto satisfeitas | Atende uso próprio; não atende ainda as condições registradas para receber dados de terceiros. |
| ✅ | Plataforma e linguagem | Node 22+, React 19, TypeScript e Express são consistentes com o código e build. |
| ✅ | Infraestrutura | EC2 ARM, volume, S3, role, proxy e HTTPS estão descritos em CloudFormation/Compose. |
| ✅ | Serviços de terceiros | Limites SES, DKIM, quota, feedback SNS e propriedade do remetente são tratados. |
| ❌ | Padrões técnicos organizacionais | Não há repositório Git, guia de contribuição, lint ou padrão organizacional formal. |

## 2. Fundamentos de arquitetura

### 2.1 Clareza

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ✅ | Diagramas claros | Há diagramas Mermaid de componentes e sequência em `brownfield-architecture.md`. |
| ✅ | Componentes e responsabilidades | Arquivos críticos e responsabilidades estão inventariados. |
| ✅ | Interações e dependências | Frontend, API, banco, worker, SES, SNS e S3 estão mapeados. |
| ✅ | Fluxos de dados | Importação, campanha, fila, envio, feedback e supressão estão descritos. |
| ✅ | Tecnologias por componente | A tabela da stack registra versões resolvidas e finalidade. |

### 2.2 Separação de responsabilidades

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ⚠️ | Limites UI, negócio e dados | Os diretórios separam camadas, mas `server/app.mjs` concentra API e orquestração. |
| ⚠️ | Responsabilidades divididas | Existem módulos de domínio, banco e provedor; o controlador central ainda acumula funções. |
| ⚠️ | Interfaces bem definidas | Rotas estão inventariadas, sem OpenAPI ou contratos gerados. |
| ❌ | Responsabilidade única | `src/App.tsx` e `server/app.mjs` são hotspots extensos. |
| ⚠️ | Preocupações transversais | Auth, headers e logs existem, mas observabilidade e auditoria não são serviços próprios. |

### 2.3 Padrões e boas práticas

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ✅ | Padrões adequados | Monólito e SQLite são proporcionais ao piloto proprietário. |
| ⚠️ | Boas práticas do setor | Há fail-closed, TLS, role e backups; faltam CI, monitoramento e migrações. |
| ⚠️ | Anti-padrões evitados | Os principais anti-padrões foram identificados, mas ainda permanecem no código. |
| ✅ | Estilo arquitetural consistente | API REST, estado local e acesso SQLite seguem padrões uniformes. |
| ⚠️ | Padrões explicados | O documento descreve comportamento, mas faltam exemplos normativos e ADRs. |

### 2.4 Modularidade e manutenção

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ❌ | Módulos coesos e fracamente acoplados | Estado integral, controlador grande e worker embutido criam acoplamento. |
| ⚠️ | Testes independentes | Backend tem boa cobertura de integração; frontend possui poucos limites unitários. |
| ❌ | Mudanças localizadas | Alterações de UI ou API frequentemente alcançam arquivos muito grandes. |
| ✅ | Descoberta de código | Árvore, arquivos críticos e rotas estão documentados. |
| ⚠️ | Arquitetura para implementação por IA | O guia reduz ambiguidade, mas hotspots e contratos implícitos aumentam risco. |

## 3. Stack e decisões técnicas

### 3.1 Seleção tecnológica

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ✅ | Tecnologias atendem ao piloto | Stack simples, operacional e validada por build/testes. |
| ⚠️ | Versões fixadas | O lockfile resolve versões exatas; `package.json` usa ranges e Caddy usa tag móvel. |
| ⚠️ | Escolhas justificadas | Adequação ao piloto é descrita, sem ADR por tecnologia. |
| ✅ | Alternativas com prós e contras | Product Brief compara ambiente dedicado, AWS do cliente e SaaS compartilhado. |
| ✅ | Compatibilidade da stack | Build e 42 testes passam com as versões instaladas. |

### 3.2 Arquitetura frontend

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ✅ | Framework e bibliotecas | React 19, Vite 7, Lucide e fontes locais estão definidos. |
| ✅ | Estado | Estado local React e snapshot `/api/state` estão documentados. |
| ⚠️ | Estrutura de componentes | Existem componentes separados, mas grande parte está em `App.tsx`. |
| ⚠️ | Responsividade | E2E cobre desktop/celular; a estratégia de breakpoints não está documentada. |
| ✅ | Build | TypeScript strict + Vite, com build validado. |

### 3.3 Arquitetura backend

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ⚠️ | Padrões de API | Rotas e autenticação são consistentes, sem versionamento, paginação ou OpenAPI. |
| ⚠️ | Limites de serviços | Domínio, DB, provedor e SNS são módulos; API/worker permanecem acoplados. |
| ✅ | Autenticação e autorização | Sessão, middleware e escopo por tenant estão especificados e testados. |
| ⚠️ | Erros | Há fail-closed e tratamento de ambiguidade, sem taxonomia/contrato único de erros. |
| ⚠️ | Escala | Limitações e destino arquitetural estão descritos; a implementação atual é vertical. |

### 3.4 Arquitetura de dados

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ✅ | Modelos definidos | Dez tabelas e seu propósito estão documentados (contagem textual corrigida em 19/10 contra o esquema; nota mantida). |
| ⚠️ | Escolha do banco justificada | SQLite é adequado ao piloto, mas não há ADR ou critério mensurável de saída. |
| ✅ | Acesso a dados | Padrões de escopo, transação, WAL e sincronismo estão descritos. |
| ⚠️ | Migração e seed | Há seed e criação idempotente; não existe versionamento/migração de esquema. |
| ✅ | Backup e recuperação | Backup via API SQLite, `integrity_check`, S3 e restauração anterior estão documentados. |

## 4. Frontend

### 4.1 Filosofia e padrões

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ✅ | Stack alinhada | React/Vite/TypeScript coincide entre manifesto, código e arquitetura. |
| ❌ | Arquitetura de componentes | Não há padrão formal como feature modules ou Atomic Design. |
| ⚠️ | Estado proporcional | Estado local atende ao piloto, mas `/api/state` integral limita evolução. |
| ✅ | Fluxo de dados | Cliente HTTP e atualização do snapshot seguem padrão previsível. |
| ✅ | Estilo | CSS global e fontes estão identificados; build empacota os ativos. |

### 4.2 Estrutura e organização

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ✅ | Diretórios documentados | A árvore ASCII cobre `src/`, `server/`, testes, scripts e infraestrutura. |
| ⚠️ | Organização segue padrão | Alguns módulos existem, mas páginas continuam concentradas em `App.tsx`. |
| ❌ | Convenções de nomes explícitas | Não há norma documentada para arquivos, componentes, hooks ou testes. |
| ⚠️ | Boas práticas do framework | TypeScript strict e componentes funcionais ajudam; tamanho dos arquivos prejudica. |
| ⚠️ | Orientação para novos componentes | Arquivos existentes servem de exemplo, sem regra clara de colocação. |

### 4.3 Design de componentes

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ❌ | Template/especificação de componente | Ausente. |
| ❌ | Props, estado e eventos documentados | Os tipos existem no código, sem documentação de contratos por componente. |
| ⚠️ | Componentes fundamentais | `src/components.tsx` existe, mas o catálogo não está documentado. |
| ⚠️ | Reutilização | Há componentes compartilhados; não há política ou testes unitários dedicados. |
| ⚠️ | Acessibilidade no design | Há Axe e teste de foco, sem requisitos por componente. |

### 4.4 Integração frontend/backend

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ✅ | Camada de API | `src/api.ts` centraliza comunicação. |
| ✅ | Cliente HTTP | Base, credenciais e respostas são tratadas em um wrapper comum. |
| ⚠️ | Erros de API | Há feedback de falha e retentativa em E2E, sem catálogo consistente por domínio. |
| ✅ | Serviços consistentes | Chamadas usam o mesmo helper e contratos TypeScript. |
| ✅ | Autenticação | Cookie HttpOnly e `/api/session` mantêm segredo fora do frontend. |

### 4.5 Rotas e navegação

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ✅ | Estratégia definida | Navegação por hash, sem dependência de roteador. |
| ⚠️ | Tabela completa de rotas | As páginas estão listadas, mas não há tabela URL → componente → permissão. |
| ✅ | Proteção | Backend exige sessão; frontend representa o estado autenticado. |
| ⚠️ | Deep linking | Hash permite links básicos; comportamento e 404 não estão especificados. |
| ✅ | Navegação consistente | Shell e menu centralizados em `App.tsx`. |

### 4.6 Desempenho frontend

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ❌ | Otimização de imagens | Não há pipeline ou política documentada. |
| ❌ | Code splitting | O bundle é único; não há divisão por rota. |
| ❌ | Lazy loading | Não há padrão registrado. |
| ❌ | Otimização de re-render | Não há orçamento, profiling ou regras específicas. |
| ❌ | Monitoramento de desempenho | Não existem RUM, Web Vitals ou alertas de frontend. |

## 5. Resiliência e operação

### 5.1 Erros e resiliência

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ⚠️ | Estratégia abrangente | Caminhos críticos são tratados; falta padrão global e classificação operacional. |
| ✅ | Retentativas adequadas | SES usa uma tentativa e falhas ambíguas exigem reconciliação manual para evitar duplicidade. |
| ⚠️ | Circuit breaker/fallback | SMTP existe como alternativa configurada, sem circuit breaker ou failover dinâmico. |
| ⚠️ | Degradação graciosa | Simulação funciona sem envio; não há modo degradado formal para DB/SES/SNS. |
| ⚠️ | Recuperação parcial | Jobs persistem e feedback é deduplicado; recovery de host/banco exige operador. |

### 5.2 Monitoramento e observabilidade

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ⚠️ | Logging | Logs estruturados existem em alguns fluxos e Compose rotaciona JSON. |
| ❌ | Monitoramento | Não há stack de métricas ou verificação contínua documentada. |
| ⚠️ | Métricas de saúde | Contagens de jobs e eventos existem, mas não formam painel operacional confiável. |
| ❌ | Alertas | Não há thresholds ou canais de alerta. |
| ✅ | Diagnóstico | Runbooks cobrem campanha bloqueada, importação, envio incerto e backup. |

### 5.3 Desempenho e escala

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ✅ | Gargalos identificados | SQLite síncrono, worker único, polling e `/api/state` integral estão registrados. |
| N/A | Cache | O piloto não possui leitura externa intensiva que exija cache; revisar ao medir carga. |
| ⚠️ | Balanceamento | A topologia atual é uma instância; o caminho futuro não define balanceador concreto. |
| ✅ | Escala vertical/horizontal | A limitação atual e migração para DB/fila/worker distribuídos estão delineadas. |
| ✅ | Dimensionamento | `t4g.small`, 20 GiB e limite de 768 MB estão registrados, com orçamento separado. |

### 5.4 Deploy e DevOps

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ✅ | Estratégia de deploy | Docker, Caddy, EC2, release em S3 e CloudFormation estão documentados. |
| ❌ | CI/CD | Não existe pipeline detectável. |
| ⚠️ | Ambientes | Desenvolvimento e produção estão definidos; staging não existe. |
| ✅ | Infraestrutura como código | Host e eventos estão em templates CloudFormation. |
| ⚠️ | Rollback e recuperação | Há backup e pacotes com hash; falta rollback automatizado e ensaiado por release. |

## 6. Segurança e conformidade

### 6.1 Identidade e autorização

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ✅ | Autenticação | Scrypt, cookie seguro e sessão persistida estão implementados. |
| ⚠️ | Autorização | Tenant é verificado; não há papéis ou permissões granulares. |
| N/A | RBAC no piloto | O piloto possui apenas proprietário; RBAC se torna obrigatório com equipe/terceiros. |
| ✅ | Sessão | Token aleatório, expiração, logout, HttpOnly, Strict e Secure estão definidos. |
| ✅ | Credenciais | Role temporária na EC2; segredos não entram no frontend ou imagem. |

### 6.2 Segurança de dados

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ✅ | Criptografia | TLS, S3/KMS e armazenamento AWS criptografado estão descritos. |
| ⚠️ | Dados sensíveis | Logs evitam contatos no import; faltam classificação e procedimentos completos. |
| ❌ | Retenção e expurgo | Não há política técnica por tipo de dado nem jobs de limpeza. |
| ✅ | Backup criptografado | S3 privado e criptografado, com arquivo local `0600`. |
| ❌ | Auditoria de acesso | Não há trilha de exportação, alteração de configuração ou aprovação de envio. |

### 6.3 Segurança de API e serviços

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ✅ | Controles de API | Sessão, tenant, origins, tokens públicos assinados e verificação SNS estão presentes. |
| ✅ | Limitação | Limites gerais, autenticação e webhook estão configurados. |
| ✅ | Validação | Zod, parser CSV e restrição de URLs/remetente validam entradas. |
| ✅ | CSRF/XSS | SameSite/Origin, escaping do renderer, URL segura e CSP via Helmet são testados. |
| ✅ | Comunicação segura | HTTPS público, TLS no Caddy e certificados SNS HTTPS com allowlist. |

### 6.4 Segurança da infraestrutura

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ✅ | Rede | Security group limita entrada web e administração usa SSM. |
| ✅ | Firewall | Regras são declaradas no template CloudFormation. |
| ✅ | Isolamento de serviço | Container sem root, filesystem read-only, capabilities removidas e no-new-privileges. |
| ✅ | Menor privilégio | Role EC2 e políticas limitam recursos e identidade SES. |
| ⚠️ | Monitoramento de segurança | Logs existem; não há detecção/alerta centralizado ou rotina documentada de revisão. |

## 7. Orientação de implementação

### 7.1 Práticas de código

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ❌ | Padrões de código | Não há guia formal nem lint configurado. |
| ⚠️ | Requisitos de documentação | O documento brownfield ajuda, mas não define regra de atualização por mudança. |
| ✅ | Expectativas de teste | Scripts e tipos de teste estão registrados. |
| ⚠️ | Organização | A árvore é descrita; princípios de dependência não são normativos. |
| ⚠️ | Nomenclatura | O código é razoavelmente consistente, sem convenção publicada. |

### 7.2 Estratégia de testes

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ⚠️ | Unitários | Há testes de parser/renderer; predomina teste integrado. |
| ✅ | Integração | API, DB, SES/SNS simulado e backup possuem testes amplos. |
| ✅ | E2E | Seis cenários Playwright cobrem fluxos centrais. |
| ⚠️ | Desempenho | Teste sintético de 15 mil não mede host, worker nem envio externo. |
| ⚠️ | Segurança | Há testes de auth, tenant e SNS, sem SAST/DAST/pentest independente. |

### 7.3 Testes frontend

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ❌ | Testes de componentes | Não há suíte dedicada. |
| ✅ | Integração de UI | Playwright cobre composição, contatos, jornada, conta e falhas. |
| ⚠️ | Regressão visual | Existem capturas/verificação visual, sem baseline automatizado por release. |
| ✅ | Acessibilidade | Axe está integrado a cenário E2E. |
| ⚠️ | Dados de teste | Seeds e workspaces isolados existem, sem política documentada para fixtures frontend. |

### 7.4 Ambiente de desenvolvimento

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ✅ | Setup local | README registra Node, `npm ci`, `.env` e `npm run dev`. |
| ✅ | Ferramentas | Versões e scripts principais estão documentados. |
| ⚠️ | Fluxo de desenvolvimento | Há comandos e regras de segurança; falta ciclo branch/review/release. |
| ❌ | Controle de versão | O diretório não é um repositório Git. |
| ✅ | Dependências | npm lockfile, `npm ci` e auditoria são usados. |

### 7.5 Documentação técnica

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ❌ | Padrão de documentação da API | Não há OpenAPI, versionamento ou geração de cliente. |
| ✅ | Arquitetura | Documento brownfield concentra arquitetura e riscos. |
| ⚠️ | Documentação no código | Existem comentários pontuais, sem expectativa formal. |
| ✅ | Diagramas | Componentes e sequência estão incluídos. |
| ❌ | Registros de decisão | Não há diretório ADR nem decisões imutáveis por mudança estrutural. |

## 8. Dependências e integrações

### 8.1 Dependências externas

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ✅ | Inventário | Dependências npm e serviços externos estão identificados. |
| ⚠️ | Versionamento | Lockfile fixa npm; imagens Docker e ranges do manifesto não seguem política formal. |
| ⚠️ | Fallback | SMTP e simulação existem, sem estratégia de continuidade para indisponibilidade AWS/host. |
| ❌ | Licenças | Não há inventário ou verificação de licenças. |
| ❌ | Atualização e patches | Não há Dependabot/Renovate, janela de atualização ou SLA de correção. |

### 8.2 Dependências internas

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ⚠️ | Mapa de dependências | Relações principais estão no diagrama, sem grafo por módulo. |
| ✅ | Ordem de build | TypeScript precede Vite; Docker multiestágio reproduz a sequência. |
| ✅ | Serviços e utilitários compartilhados | Banco, domínio, provedor, importador e cliente HTTP estão identificados. |
| ⚠️ | Ciclos eliminados | Não foram encontrados sintomas, mas não há verificação automatizada. |
| N/A | Versionamento interno | Há um único pacote, sem módulos publicados separadamente. |

### 8.3 Integrações de terceiros

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ✅ | Identificação | SES, SNS, S3, KMS, Cloudflare e SMTP estão registrados. |
| ✅ | Abordagem | Fluxos e responsabilidades estão descritos. |
| ✅ | Autenticação | IAM role temporária, tópico permitido e assinatura SNS são especificados. |
| ✅ | Falhas | Erros ambíguos, feedback antecipado, bounce e complaint têm comportamento definido. |
| ✅ | Limites e quotas | Cota SES, limite do CSV e fila estão considerados. |

## 9. Adequação para agentes de IA

### 9.1 Modularidade

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ❌ | Componentes com tamanho apropriado | `App.tsx`, `styles.css` e `server/app.mjs` são grandes demais para mudanças locais confiáveis. |
| ⚠️ | Dependências minimizadas | Módulos backend ajudam, mas aplicação e worker compartilham estado/processo. |
| ⚠️ | Interfaces claras | Rotas são documentadas, sem schema executável. |
| ❌ | Responsabilidade singular | Hotspots acumulam páginas e orquestração. |
| ⚠️ | Organização para compreensão | O mapa brownfield ajuda; faltam módulos por feature e contratos. |

### 9.2 Clareza e previsibilidade

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ✅ | Padrões consistentes | Rotas, tenant e chamadas do cliente seguem convenções repetidas. |
| ⚠️ | Lógica complexa decomposta | SES/SNS e domínio são separados; orquestração continua concentrada. |
| ✅ | Abordagens compreensíveis | Stack é convencional e direta. |
| ⚠️ | Exemplos | Testes funcionam como exemplos, sem cookbook de implementação. |
| ⚠️ | Responsabilidades explícitas | Arquivos críticos são descritos; funções internas não possuem mapa. |

### 9.3 Orientação de implementação

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ✅ | Orientação detalhada | Regras de mudança segura e runbooks foram documentados. |
| ❌ | Templates de estrutura | Não há templates para endpoint, componente, migração ou teste. |
| ✅ | Padrões específicos | Tenant, supressão, renderer e SES/SNS possuem regras explícitas. |
| ✅ | Armadilhas | Falha ambígua, WAL, entrega versus caixa de entrada e gates estão destacados. |
| ✅ | Implementações similares | O inventário de arquivos e os testes oferecem referências concretas. |

### 9.4 Prevenção e tratamento de erros

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ✅ | Redução de erros | Fail-closed, idempotência local, supressão e confirmação explícita reduzem risco. |
| ✅ | Validação | Zod, CSV, URL, origem e assinatura estão definidos. |
| ⚠️ | Autorrecuperação | Restart de container e retry SNS ajudam; banco/host e jobs ambíguos exigem operador. |
| ✅ | Testes claros | Testes nomeiam comportamento e risco. |
| ✅ | Debugging | IDs de importação, jobs, provider IDs e runbooks suportam diagnóstico. |

## 10. Acessibilidade

### 10.1 Padrões

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ⚠️ | HTML semântico | A implementação usa elementos semânticos, sem norma explícita. |
| ⚠️ | ARIA | Há uso pontual e Axe, sem guia de ARIA. |
| ⚠️ | Teclado | E2E verifica foco, sem matriz de navegação por componente. |
| ⚠️ | Gestão de foco | Há validação parcial, sem estratégia para modais, erros e mudanças de página. |
| ⚠️ | Leitor de tela | Axe reduz erros automáticos; não há teste manual documentado. |

### 10.2 Testes

| Status | Item | Evidência ou lacuna |
| --- | --- | --- |
| ✅ | Ferramentas | Axe + Playwright estão instalados e usados. |
| ⚠️ | Integração no fluxo | O comando existe, mas não há CI que o execute por mudança. |
| ❌ | Meta de conformidade | Não foi definido WCAG 2.2 A/AA. |
| ⚠️ | Teste manual | Houve inspeções anteriores, sem roteiro recorrente. |
| ✅ | Automação | Cenário E2E cobre acessibilidade desktop e móvel. |

## Avaliação de risco e impacto

| Prioridade | Risco | Mitigação | Impacto estimado no trabalho |
| --- | --- | --- | --- |
| Crítica | Mudanças sem Git/CI e rollback confiável | Inicializar repositório privado, proteger segredos, criar checks de build/test/audit e processo de release | Pequeno para iniciar; médio para completar pipeline e rollback |
| Alta | Conta de terceiros sem controles de identidade | MFA, recuperação segura, verificação, RBAC, convites, revogação e auditoria | Médio; afeta modelo de usuário, UI, API e dados |
| Alta | Monólito síncrono sem escala segura | Separar worker, adotar fila, criar migrações e planejar PostgreSQL antes do SaaS | Alto; mudança estrutural e migração de dados |
| Alta | Incidentes sem detecção rápida | Métricas, logs centralizados, health checks externos e alertas de fila/disco/SES/custo | Médio; inclui infraestrutura e runbooks |
| Alta | Retenção e LGPD apenas documentadas | Inventário de dados, prazos, expurgo, exportação, auditoria e contratos | Médio; exige decisão jurídica e implementação técnica |

## Recomendações

### Obrigatórias antes de receber dados de empresas externas

1. Colocar o projeto em repositório privado e criar CI com build, testes, E2E, audit e verificação de infraestrutura.
2. Implementar identidade para equipes: recuperação, verificação de email, MFA, RBAC, convites, revogação e auditoria.
3. Definir e implementar retenção, expurgo, exportação e trilhas de acesso alinhadas ao uso real e à LGPD.
4. Separar remetente, credenciais, quota, feedback e backups por cliente; para o primeiro piloto externo, preferir ambiente dedicado.
5. Adicionar monitoramento e alertas antes de assumir SLA ou operação contínua.
6. Realizar revisão de segurança independente e testes de acesso cruzado antes de bases reais de terceiros.

### Recomendadas antes de ampliar o piloto próprio

1. Inicializar Git e registrar releases imutáveis.
2. Extrair rotas/serviços de `server/app.mjs` e páginas/features de `src/App.tsx`.
3. Criar migrações versionadas e teste recorrente de restauração.
4. Definir métricas operacionais e alertas mínimos.
5. Formalizar padrões de código, nomes, API, testes e ADRs.
6. Definir WCAG 2.2 AA como meta e roteiro manual de acessibilidade.

### Melhorias posteriores

- OpenAPI e paginação;
- code splitting e monitoramento de Web Vitals;
- testes unitários de componentes e regressão visual;
- inventário de licenças e automação de atualizações;
- catálogo de componentes e templates para implementação;
- PostgreSQL, fila distribuída e workers separados quando o uso medido justificar.

## Prontidão para implementação por IA

A documentação atual já fornece bom contexto sobre fluxos, riscos e regras que não podem ser quebradas. Agentes conseguem realizar correções pequenas com segurança se lerem `brownfield-architecture.md`, os testes e os módulos afetados. Alterações grandes continuam arriscadas porque contratos são implícitos, arquivos centrais são extensos e não há CI ou versionamento para limitar regressões.

Antes de delegar refatorações ou funcionalidades comerciais a agentes, criar uma story com critérios de aceitação, gerar os arquivos de contexto da opção 14, limitar o conjunto de arquivos, exigir testes correspondentes e revisar mudanças de tenant, envio, supressão e credenciais com atenção especial.

## Decisão arquitetural

**Piloto próprio:** pode continuar com os gates atuais, desde que `SEND_ENABLED=false` permaneça até autorização específica, o endereço postal seja preenchido e cada teste/envio tenha revisão operacional.

**Piloto externo dedicado:** bloqueado pelos itens obrigatórios de identidade, auditoria, retenção, isolamento operacional, monitoramento e revisão de segurança.

**SaaS compartilhado:** bloqueado; exige nova base de dados, fila/worker separados, isolamento defensivo no banco, configuração por organização, billing, abuso, observabilidade e recuperação compatíveis com múltiplos clientes.

## Efeitos desta execução

- Criado este relatório de validação.
- Atualizados `dist/` e `tsconfig.tsbuildinfo` pelo build local.
- Nenhuma configuração de produção, DNS, AWS, SES ou banco operacional foi alterada.
- Nenhum email foi enviado.

