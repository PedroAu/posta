# Arquitetura evolutiva do Posta: paridade do núcleo de email marketing

**Estado:** proposta arquitetural brownfield para orientar stories; não autoriza implementação, implantação ou envio  
**Análise local:** 25/10/2026  
**Responsável:** @architect (Aria)  
**Escopo:** objetivo ativo de tornar o Posta operacionalmente comparável ao núcleo de Brevo e Mailchimp, preservando o piloto RH Cursos e seus gates humanos

**Reconciliação de produto — 03/11/2026:** o proprietário escolheu recuperação somente por correção forward para a Story 1.1. No uso proprietário do programa, esta diretriz prevalece sobre referências anteriores que pressupunham retorno à release anterior; o procedimento é definido na [ADR-006](decisions/ADR-006-recuperacao-forward.md). Preservam-se histórico e evidências dos ensaios de reversão física quando aplicáveis. Nenhuma recuperação, implantação ou autorização de envio é comprovada por esta alteração documental.

## 1. Decisão arquitetural central

O Posta deve evoluir incrementalmente como um sistema de campanha durável e auditável. A sequência segura é preservar a implantação atual de uso próprio, separar gradualmente os domínios que hoje convivem no mesmo processo e somente adotar uma arquitetura compartilhada para terceiros depois que isolamento, identidade, quotas, observabilidade e recuperação estiverem comprovados.

Até esse gate, o produto continua sendo um piloto de proprietário único. A existência do campo `tenant` não prova isolamento suficiente para SaaS, e a aprovação do Amazon SES não autoriza campanhas.

A paridade pretendida é do ciclo operacional definido no objetivo: configurar público e conteúdo, testar, revisar, aprovar uma versão, agendar, processar com segurança, acompanhar estados confiáveis e executar automações reais. O documento não propõe copiar toda a superfície de Brevo ou Mailchimp.

## 2. Fontes e rastreabilidade

| Necessidade | Evidência atual | Implicação arquitetural |
|---|---|---|
| Campanha ponta a ponta | [`server/app.mjs`](../../server/app.mjs), [`docs/operacao.md`](../operacao.md) | Preservar revisão, fila, pausa, cancelamento e supressão; acrescentar versão/aprovação e agendamento real |
| Contatos e segmentos | [`server/db.mjs`](../../server/db.mjs), [`server/domain.mjs`](../../server/domain.mjs) | Substituir a tag única por um modelo extensível, com migração compatível |
| Feedback do provedor | [`server/ses-events.mjs`](../../server/ses-events.mjs), [`docs/api.md`](../api.md) | Manter entrega, bounce e complaint separados de aceitação; ampliar correlação e relatórios |
| Automação | [`server/app.mjs`](../../server/app.mjs), [`src/Automations.tsx`](../../src/Automations.tsx) | O designer atual é uma simulação; execução requer runtime durável próprio |
| Operação e recuperação | [`docs/recuperacao-e-incidentes.md`](../recuperacao-e-incidentes.md), [`infra/aws/compose.yaml`](../../infra/aws/compose.yaml) | Adicionar métricas, alertas, reconciliação e ensaio de restauração antes de operação autônoma |
| Segurança e SaaS | [`docs/security-analysis-20261015.md`](../security-analysis-20261015.md), [`docs/PRODUCT-BRIEF.md`](../PRODUCT-BRIEF.md) | Corrigir identidade e operação antes de clientes externos; só depois decidir arquitetura compartilhada |
| Estado publicado | [`docs/estado-do-projeto.md`](../estado-do-projeto.md), [`docs/validacao-primeira-campanha-20261021.md`](../validacao-primeira-campanha-20261021.md) | Evidências são datadas; nenhuma delas substitui consulta ao runtime para afirmar estado atual |

## 3. Arquitetura existente comprovada

### 3.1 Componentes

| Componente | Implementação atual | Limite relevante |
|---|---|---|
| Interface | React 19 + Vite; estado carregado por API | A interface concentra exportações e parte do fluxo operacional |
| API | Express 5 em `server/app.mjs` | Autenticação, contatos, campanhas, fila, webhook e worker estão no mesmo módulo/processo |
| Persistência | SQLite síncrono, WAL, tabelas relacionais e JSON em `entities` | Não há migrações formais; entidades de campanha, segmento e automação não têm schema relacional versionado |
| Fila | Tabela `jobs`, consultada a cada dois segundos pelo mesmo processo HTTP | Um worker por banco; sem coordenação distribuída ou lease durável |
| Provedor | Adaptadores SES e SMTP globais ao servidor | SES é restrito ao proprietário/remetente configurado; não existe configuração de provedor por organização |
| Eventos | Webhook SNS assinado, deduplicação e correlação por provider ID/email | Cobre delivery, bounce e complaint; não existe modelo geral de eventos de comportamento/conversão |
| Implantação | Um container da aplicação, Caddy, volume SQLite, AWS EC2/S3/SNS/SSM documentados | A documentação de implantação é evidência histórica; este trabalho não consultou produção ao vivo |
| Backups | Cópia consistente SQLite e armazenamento privado documentados | Integridade/cópia não provam restauração completa e recorrente |

### 3.2 Estados atuais

Campanha: `draft`, `scheduled`, `queued`, `paused`, `cancelled`, `simulated`, `sent`, `failed`, `suppressed`.

Job: `preview`, `queued`, `processing`, `simulated`, `accepted`, `failed`, `suppressed`, `cancelled`.

Feedback independente: `delivered`, `bounced`, `complained`.

O estado `accepted` indica aceitação do provedor. O estado `sent` indica que a fila terminou sem falha registrada. Nenhum deles comprova entrega, caixa principal, leitura ou conversão.

### 3.3 Comportamentos de segurança que devem ser preservados

- Reinício converte `processing` em falha incerta e pausa campanhas reais; não há reenvio automático.
- Falha após chamar o provedor é tratada como potencialmente ambígua.
- Pausa, cancelamento e descadastro são conferidos antes da transmissão.
- Supressão é persistente e impede jobs pendentes e futuras importações inscritas.
- `SEND_ENABLED` e `TEST_SEND_ENABLED` são gates distintos e externos ao conteúdo da campanha.
- O público e o HTML de cada job são congelados quando a fila é criada.
- Rotas privadas derivam a organização da sessão; endpoints públicos exigem token individual ou assinatura SNS.

## 4. Lacunas estruturais por fase

| Fase | Estado atual | Lacuna que bloqueia o resultado |
|---|---|---|
| 1. Campanha real pelo painel | Envio imediato existe; agendamento cria fila `local`; aprovação fica fora do produto | Não há versão imutável aprovada, autorização persistida, agendamento real ou reconciliação operacional guiada |
| 2. Contatos e segmentos | Um campo `tag`; segmento compara igualdade | Não há múltiplas tags, atributos tipados, condições compostas ou snapshot explicável do segmento |
| 3. Tracking e resultados | Aceitação e feedback SES de entrega/bounce/complaint | Não há click/conversion event, atribuição, política de privacidade ou relatório por campanha consistente |
| 4. Formulários e automações | Cadastro/importação interna; automação apenas simula | Não há inscrição pública, double opt-in, preferências, entrada durável de jornada ou execução temporal |
| 5. Operação e entregabilidade | Diagnóstico SES sob demanda, logs locais e backups documentados | Não há telemetria central, alertas comprovados, fila de reconciliação ou ensaio recorrente de recuperação |
| 6. SaaS para terceiros | Escopo lógico por `tenant`; cadastro público fechado | Identidade, RBAC, remetente/provedor, eventos, quotas, cobrança, dados e operação não estão isolados suficientemente |

## 5. Invariantes do sistema-alvo

### INV-01 — Autorização vinculada

Uma aprovação deve referenciar uma versão imutável da campanha, o público resolvido, a contagem elegível, remetente, finalidade e janela de execução. Alterar qualquer componente invalida a aprovação.

### INV-02 — Gates independentes

Revisão técnica, aprovação humana, disponibilidade do provedor, habilitação administrativa, agendamento e execução são estados distintos. Nenhum estado autoriza implicitamente o próximo.

### INV-03 — Sem duplicação ambígua

Uma chamada ao provedor sem resultado conclusivo nunca é repetida automaticamente. O job entra em reconciliação e somente uma decisão registrada pode liberá-lo, encerrá-lo ou criar uma nova tentativa.

### INV-04 — Consentimento no momento do envio

Consentimento, status e supressão são revalidados imediatamente antes da transmissão. Um snapshot de público não pode contornar descadastro posterior.

### INV-05 — Evidência de estado

`queued`, `processing`, `accepted`, `delivered`, `bounced`, `complained`, `clicked`, `converted`, `suppressed`, `cancelled` e `uncertain` são eventos/estados diferenciados. Relatórios não devem inferir um deles a partir de outro.

### INV-06 — Isolamento integral

Dados, remetentes, credenciais, quotas, jobs, eventos, exportações, logs e backups pertencem a uma organização. Um identificador de outra organização nunca amplia acesso.

### INV-07 — Operação sem UI

Cada capacidade operacional precisa de contrato de serviço/CLI verificável antes do painel, conforme a constituição AIOX. A interface consome esses contratos e não é a única forma de inspecionar ou recuperar o sistema.

### INV-08 — Compatibilidade do piloto

Migrações preservam contatos, supressões, jobs, campanhas, tokens, feedback e configurações da RH Cursos. Ausência de dado novo recebe default seguro; não habilita envio.

## 6. Arquitetura lógica evolutiva

```text
Operador / CLI / Painel
          |
   API de controle e consulta
          |
  +-------+----------+-------------+----------------+
  |                  |             |                |
Campanhas        Audiências     Jornadas       Identidade/quotas
  |                  |             |                |
  +---------- domínio e auditoria transacional -----+
                         |
                Agenda + fila durável
                         |
             Workers com claim/lease/fairness
                         |
             Adaptador de provedor autorizado
                         |
        SES/SMTP <----> ingestão de eventos
                         |
           eventos normalizados + relatórios
                         |
          métricas, alertas e reconciliação
```

Esta é uma separação de responsabilidades, não uma exigência de microserviços. Durante o piloto, os módulos podem continuar no mesmo deploy desde que os contratos, transações e ownership estejam explícitos. Separar processos só se torna obrigatório quando a confiabilidade da agenda/fila ou a concorrência de organizações exigir.

### 6.1 Campanhas, versões e aprovação

O agregado de campanha deve separar conteúdo editável de versão executável:

1. `draft`: editável, sem autorização.
2. `reviewed`: revisão técnica calculada sobre versão e audiência identificadas.
3. `approved`: aprovação humana persistida com identidade, timestamp e hashes/IDs da versão e público.
4. `scheduled`: instrução de execução real, com fuso/instante normalizado e aprovação ainda válida.
5. `queued` / `paused` / `cancelled`: controle durável da fila.
6. `completed_with_warnings`, `completed`, `failed` ou `reconciliation_required`: fechamento calculado a partir dos jobs e decisões de reconciliação.

Os nomes finais dos estados e o modelo de aprovação devem ser definidos na story de produto. O requisito arquitetural é impedir transições que usem aprovação obsoleta.

### 6.2 Agenda e fila

O scheduler real deve:

- localizar instruções vencidas por índice, usando data persistida e UTC como referência interna;
- validar novamente a aprovação e os gates administrativos antes de criar/liberar jobs reais;
- ser idempotente na materialização da fila;
- registrar quem agendou, quando e qual fuso foi apresentado;
- tolerar reinício sem duplicar transmissões;
- separar resultado incerto de falha confirmada;
- oferecer pausa/cancelamento duráveis e reconciliação explícita;
- expor backlog, idade do job, throughput, falhas, throttling e estado do provedor.

Para mais de um worker, o claim precisa ser atômico e possuir ownership/lease observável. A escolha entre continuar com SQLite em ambiente dedicado ou adotar outra fila/banco depende de testes de concorrência e do modelo comercial; não foi decidida aqui.

### 6.3 Audiências

O caminho de migração deve manter `contacts.tag` durante compatibilidade e introduzir:

- conjunto de tags por contato;
- atributos definidos pela organização, com tipo e regras de normalização;
- definição de segmento versionada, com condições `all`/`any` e operadores permitidos;
- explicação de inclusão/exclusão e contagem reproduzível;
- snapshot de audiência para aprovação, sem impedir supressões posteriores.

O desenho de tabelas, índices e migrações pertence ao @data-engineer. A arquitetura exige integridade por tenant, unicidade coerente de email, compatibilidade e dual-read durante a transição, além de recuperação forward e restauração em cópia ensaiadas.

### 6.4 Eventos, tracking e conversões

Eventos do provedor e eventos próprios devem ser normalizados em um envelope com: organização, campanha, versão, job/contato quando aplicável, tipo, instante do evento, origem, identificador externo, chave de deduplicação e metadados minimizados.

Para cliques, o redirecionamento precisa usar token não enumerável, validar o destino previamente autorizado e registrar evento antes de redirecionar. A política deve abordar bots, privacidade e retenção. Conversão exige uma origem autenticada ou tokenizada e definição explícita de janela/atribuição; não deve ser inferida apenas de um clique.

Tracking de abertura não consta como requisito do objetivo e permanece fora desta decisão, sujeito a análise de privacidade e confiabilidade.

### 6.5 Formulários, preferências e double opt-in

O fluxo público precisa manter separado:

`submitted -> pending_confirmation -> subscribed` ou `expired/rejected`.

Tokens devem ser não enumeráveis, de uso único e com expiração. A confirmação registra versão do formulário, finalidade, origem e instante. A central de preferências deve permitir descadastro global e, se aprovado pelo produto, preferências granulares sem reativar uma supressão global por acidente.

### 6.6 Runtime de automações

O designer deixa de ser a fonte de execução. Uma versão publicada da jornada deve ser imutável; cada entrada cria uma execução durável com estado por etapa.

O runtime precisa de:

- gatilhos deduplicados;
- espera persistida, sem timer mantido apenas em memória;
- condições avaliadas com a versão correta dos dados/regras;
- limite de frequência e prevenção de reentrada;
- saída por descadastro, inelegibilidade, término ou cancelamento;
- vínculo de cada email a template/campanha versionados;
- pause/cancel/retry/reconciliation auditáveis;
- trilha por contato sem expor dados em logs gerais.

### 6.7 Provedores e entregabilidade

No piloto, o remetente e a configuração SES continuam globais e restritos ao proprietário. Para terceiros, cada organização precisa ter configuração autorizada e identidade própria, com correlação de eventos e supressões no mesmo limite de confiança.

SPF, DKIM e DMARC devem aparecer como controles observáveis, mas o Posta não deve declarar autenticação ou reputação apenas porque existe configuração gravada. Diagnóstico recente, eventos, métricas de bounce/complaint e limites do provedor precisam alimentar gates e alertas.

## 7. Fronteiras de segurança

| Fronteira | Regra |
|---|---|
| Navegador -> API | Sessão segura, CSRF explícito nas mutações privadas, rate limit por usuário/organização e auditoria de ações sensíveis |
| API -> banco | Toda operação escopada por organização; mutações de aprovação/fila transacionais |
| Worker -> provedor | Credenciais temporárias/mínimas, remetente autorizado e quotas antes da transmissão |
| Provedor -> webhook | Assinatura/tópico/região validados, deduplicação e payload limitado |
| Link público -> contato | Token não enumerável, finalidade restrita, dados minimizados e rate limit |
| Operação -> produção | Deploy, habilitação de envio e autorização de campanha são gates separados e registrados |
| Suporte -> cliente | Acesso administrativo excepcional, temporal e auditado; sem privilégio implícito entre tenants |

Antes de qualquer empresa externa, permanecem bloqueadores os achados de identidade, sessão, autorização, retenção, auditoria e operação de [`docs/security-analysis-20261015.md`](../security-analysis-20261015.md).

## 8. Observabilidade e reconciliação

O plano mínimo deve produzir métricas e alertas por organização e globais:

- jobs por estado, idade e campanha;
- scheduler atrasado e campanhas vencidas não materializadas;
- worker saudável, última execução e duração;
- taxa/volume de aceitação, entrega, bounce, complaint e supressão;
- feedback sem correlação e eventos duplicados/inválidos;
- resultados incertos aguardando decisão;
- throttling, quota restante e indisponibilidade do provedor;
- falha/idade do backup, integridade, espaço e resultado do ensaio de restauração;
- logins e mudanças sensíveis, sem incluir conteúdo ou listas completas.

A reconciliação deve ser uma fila operacional própria, com estado, responsável, evidência consultada e decisão. A ausência de feedback não pode converter automaticamente `accepted` em `delivered`.

## 9. Migração versionada e sequência de entrega

### Marco 0 — Governança técnica

- Criar stories e critérios de aceitação antes de código.
- Introduzir migrations versionadas e um comando CLI de inspeção/preflight.
- Baseline de testes e dados; backup consistente antes de cada migração.
- Definir contrato de compatibilidade e procedimento de recuperação forward.
- Não alterar gates de envio.

**Saída:** migração e recuperação forward exercitadas em cópia, backup/manifesto e restauração verificados, com integridade e dados essenciais comparados. A reversão física segura, quando implementada, exige teste próprio.

### Marco 1 — Ciclo de campanha real

- Modelar versão, revisão, aprovação e invalidação.
- Implementar agendamento real como nova capacidade; manter agendamento local atual durante transição.
- Adicionar reconciliação de resultado incerto e relatório coerente por campanha.
- Expor CLI/contratos antes do painel.

**Saída:** campanha sintética percorre draft até encerramento usando provedor simulado; reinício, pausa, cancelamento e aprovação obsoleta são testados. Teste externo ou campanha real continuam dependendo de autorização separada.

### Marco 2 — Audiências extensíveis

- Acrescentar múltiplas tags e atributos com dual-read/dual-write temporário.
- Migrar a tag principal existente sem perder o mapa histórico.
- Acrescentar segmento composto e snapshot explicável.

**Saída:** contagens antes/depois reconciliadas; supressões, consentimento e jobs históricos preservados; recuperação forward e restauração em cópia comprovadas.

### Marco 3 — Eventos e resultados

- Normalizar eventos atuais e adicionar clique/conversão com políticas definidas.
- Relatórios passam a usar eventos reais diferenciados por origem e confiabilidade.

**Saída:** deduplicação, bot/retention policy, destino seguro, correlação e exportação são testados; demonstrações não aparecem como resultado real.

### Marco 4 — Captação e automações

- Formulário/double opt-in/preferências.
- Versão publicada de jornada e runtime durável.
- Limites de frequência, saída e reconciliação.

**Saída:** jornada sintética sobrevive a reinício e completa ponta a ponta sem duplicar mensagens; qualquer transmissão externa depende de gate específico.

### Marco 5 — Operação comprovada

- Métricas, alertas e runbooks acionáveis.
- Ensaio de restauração e falhas de scheduler/worker/provedor.
- Verificação de SPF/DKIM/DMARC e reputação no contexto autorizado.

**Saída:** evidências demonstram detecção, contenção e recuperação; saúde HTTP não é usada como prova suficiente.

### Marco 6 — Produto para terceiros

Primeiro validar ambiente dedicado/assistido com remetente e dados separados. Antes de SaaS compartilhado, decidir e implementar banco gerenciado, fila/workers separados, defesa no banco, quotas/fairness, cobrança e isolamento de eventos/logs/backups.

**Saída:** testes sistemáticos de acesso cruzado e abuso, recuperação, auditoria e operação passam antes de cadastro comercial. O resultado ainda requer aprovação humana para abertura e gastos.

## 10. Estratégia de compatibilidade e rollback

Para preservar links históricos, o título mantém a palavra rollback; a estratégia operacional vigente de uso proprietário é recuperação exclusivamente forward conforme [ADR-006](decisions/ADR-006-recuperacao-forward.md). A restauração de um backup em cópia recupera um estado para análise e validação; uma correção forward é uma versão compatível e identificada aplicada após contenção e ensaio. Nenhuma implica que o binário anterior possa operar o banco atual. A restauração no ambiente operacional ou retomada requer decisão e autorização específicas.

- Migrações são aditivas antes de remover campos/formatos antigos.
- Leitura antiga permanece durante uma janela definida; escrita dupla só é usada quando houver verificador de divergência.
- Cada backfill registra contagens, hash/manifesto e divergências; não é repetido por inferência.
- Jobs já materializados preservam HTML, destinatário, token, modo e estados.
- Supressões nunca são apagadas pela recuperação; histórico e ledger/checksums aplicados são preservados.
- Versões antigas de campanha permanecem somente leitura.
- A versão corrigida deve declarar compatibilidade com o schema efetivamente aplicado; não executar a release anterior como requisito de recuperação nem alterar checksums de migrations aplicadas. Reversão física, quando disponível e segura, exige evidência própria e não é pressuposta.
- Antes de produção: backup/manifesto, integridade, espaço, fila e processos contidos, gates desligados e recuperação forward exercitada em cópia com a versão corretiva identificada. Chamadas já iniciadas ou ambíguas exigem reconciliação; qualquer falha mantém contenção.

## 11. Decisões abertas

| ID | Decisão | Gate para decidir |
|---|---|---|
| ADR-PEND-01 | Continuar SQLite dedicado após os primeiros marcos ou migrar antes | Medição de concorrência, volume, restauração e modelo comercial |
| ADR-PEND-02 | Tecnologia de fila/agenda durável para múltiplos workers | Requisitos de disponibilidade, custo e throughput aprovados |
| ADR-PEND-03 | Modelo de ambiente dedicado, AWS do cliente ou SES compartilhado | Piloto próprio concluído e oferta comercial validada |
| ADR-PEND-04 | Semântica de segmentos e atributos personalizados | PRD e exemplos reais aprovados; desenho pelo @data-engineer |
| ADR-PEND-05 | Política de clique, bots, conversão, retenção e atribuição | Produto, privacidade/LGPD e métricas de negócio aprovados |
| ADR-PEND-06 | Papéis, segregação criador/aprovador e suporte | Matriz de responsabilidades e risco aprovada |
| ADR-PEND-07 | Provedor de identidade, MFA e cobrança | Requisitos comerciais, segurança, custo e integração definidos |

Nenhuma decisão aberta impede stories do Marco 0 e a especificação do Marco 1. Ela impede assumir tecnologia ou declarar prontidão de SaaS.

## 12. Riscos prioritários

1. **Envio duplicado por recuperação inadequada.** Mitigação: idempotência de materialização, claim atômico e reconciliação sem retry automático.
2. **Aprovação aplicada a conteúdo/público alterado.** Mitigação: versão imutável e vínculo criptográfico/identificadores estáveis, definido na story.
3. **Métrica enganosa.** Mitigação: event taxonomy explícita e relatórios que exponham origem/confiabilidade.
4. **Perda de segmentação histórica.** Mitigação: migração aditiva, reconciliação por contato e preservação do mapa completo.
5. **Vazamento entre organizações.** Mitigação: isolamento em todas as superfícies e testes negativos antes de terceiros.
6. **Worker único paralisar API/agenda.** Mitigação: métricas agora e separação de processo quando SLO/concorrência exigirem.
7. **Expansão prematura para SaaS.** Mitigação: gate explícito após piloto próprio e operação comprovada.
8. **Documentação divergir do runtime.** Mitigação: evidência datada por release e consulta atual antes de afirmações operacionais.

## 13. Evidência exigida por marco

Cada story deve nomear a prova correspondente, no mínimo:

- testes unitários/de integração que cubram transições e invariantes;
- teste de migração, restauração e correção forward em cópia representativa; reversão física apenas quando declarada e comprovada;
- build e checks definidos pelo projeto;
- teste de isolamento e autorização conforme o escopo;
- teste de reinício/falha para scheduler, fila ou automação;
- manifesto de dados/contagens antes e depois quando houver backfill;
- prova separada de código, implantação, configuração do provedor e operação real;
- documentação atualizada com data e limites da evidência.

Este documento está pronto para alimentar o PRD, a criação das stories e o desenho detalhado do @data-engineer. Ele não autoriza código, deploy, envio, ativação de gates, contratação ou cadastro externo.
