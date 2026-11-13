# PRD brownfield — Posta: núcleo operacional comparável a Brevo e Mailchimp

**Status:** proposta consolidada para arquitetura e decomposição em stories  
**Versão:** 1.1  
**Data:** 25/10/2026  
**Responsável pelo produto:** AIOX Product Manager  
**Escopo:** workspace `/Users/pedroaugusto/Documents/Pedro/Emails`

**Reconciliação de produto — 03/11/2026:** o proprietário escolheu recuperação somente por correção forward em vez de exigir a execução da release anterior para a Story 1.1. Para o programa de uso proprietário, CR-008 e NFR-008 passam a exigir recuperação segura forward e restauração ensaiável, conforme [ADR-006](../architecture/decisions/ADR-006-recuperacao-forward.md). Essa decisão não comprova recuperação, não apaga a evidência histórica dos testes de rollback nem autoriza operação em produção. Qualquer futura oferta para terceiros deverá reavaliar seus requisitos de recuperação antes da abertura.

## 1. Propósito e leitura correta

Este PRD transforma o objetivo persistente do projeto em requisitos verificáveis para evoluir o Posta do piloto proprietário da RH Cursos para uma plataforma que cubra, com autonomia operacional, o núcleo de email marketing encontrado em produtos como Brevo e Mailchimp. “Comparável” significa cobrir o ciclo principal de campanha, segmentação, mensuração, captação e automação com estados confiáveis; não significa copiar todas as funções, canais, integrações, interfaces ou promessas comerciais desses produtos.

O documento organiza o trabalho, mas não autoriza código, implantação, envio, ativação do provedor, contratação, aumento de gasto ou abertura comercial. Cada gate externo continua exigindo autorização humana específica.

## 2. Fontes e rastreabilidade

As afirmações e requisitos abaixo derivam das seguintes fontes locais:

| Fonte | Evidência usada |
| --- | --- |
| [Estado consolidado](../estado-do-projeto.md) | Piloto proprietário; SQLite; um worker; SES/SNS; controles de envio desligados no último registro; lacunas operacionais e comerciais. |
| [Arquitetura brownfield](../brownfield-architecture.md) | Componentes, contratos, estados, implantação AWS, limites da persistência e dívida técnica. |
| [Contrato HTTP](../api.md) | Fluxos atuais de contatos, campanhas, filas, eventos, descadastro e automações simuladas. |
| [Análise de segurança](../security-analysis-20261015.md) | Achados de identidade, autorização, dados, observabilidade e gates anteriores a clientes externos. |
| [Brief comercial](../PRODUCT-BRIEF.md) | Uso próprio como primeira fase; modelos comerciais futuros; isolamento por cliente e controle de reputação. |
| [Validação da primeira campanha](../validacao-primeira-campanha-20261021.md) | Rascunho publicado com hash/audiência reconciliados, zero jobs e zero mensagens; aprovação e habilitação separadas. |
| [README](../../README.md) | Capacidades implementadas, configuração SES/SMTP, fila, testes e lacunas declaradas. |
| Código em `server/` e `src/` | Rotas e estados vigentes, `sendMode: local` no agendamento, automações simuladas e gates `SEND_ENABLED`/`TEST_SEND_ENABLED`. |

## 3. Fatos atuais, hipóteses e decisões pendentes

### 3.1 Fatos atuais verificados nos artefatos

- A aplicação é um monólito modular React/Vite + Express, com SQLite em WAL e worker por polling no mesmo processo.
- Contatos têm uma tag principal; segmentos atuais correspondem a uma tag, sem condições booleanas compostas.
- Campanhas possuem rascunho, revisão, prévia, teste local, teste SES restrito, fila, pausa, retomada e cancelamento.
- O endpoint de agendamento grava `sendMode: local`; portanto, o agendamento atual executa simulação, não transmissão real.
- Eventos assinados do SES registram entrega, bounce e complaint; bounce permanente e complaint geram supressão.
- Automação possui editor e simulação, mas não executa jornada real nem envia mensagens.
- Não há tracking real de clique ou conversão, formulários de inscrição, double opt-in, central de preferências, RBAC, recuperação de senha, MFA ou cobrança.
- A configuração SES/remetente é global e restrita ao proprietário; organizações da aplicação não equivalem a tenants de envio.
- Não há repositório Git detectável, migração formal de banco, CI operacional ou versionamento de API.
- A última evidência documentada não é consulta ao vivo e não prova o estado atual do host, SES, DNS ou filas.

### 3.2 Hipóteses que precisam de validação

- **HYP-01:** Um operador da RH Cursos obtém valor suficiente ao concluir campanhas e automações sem intervenção técnica rotineira.
- **HYP-02:** Segmentação por múltiplos interesses e comportamento melhora a utilidade do Posta para divulgação de cursos.
- **HYP-03:** Um piloto assistido e dedicado é uma etapa comercial mais segura que abrir imediatamente um SaaS compartilhado.
- **HYP-04:** O SES continua adequado como motor de envio para o piloto próprio; custo, reputação e operação precisam ser medidos antes de ampliar o modelo.
- **HYP-05:** Cliques e conversões fornecem sinal operacional mais confiável que abertura isolada para decisões de campanha.

Nenhuma hipótese acima constitui fato de mercado, contrato, venda, preço, demanda ou resultado de entregabilidade.

### 3.3 Decisões pendentes

| ID | Decisão | Momento de resolução | Dono recomendado |
| --- | --- | --- | --- |
| DEC-01 | Critério exato de aprovação: um proprietário ou fluxo criador/aprovador. | Arquitetura da fase 1 | Produto + proprietário |
| DEC-02 | Política de retenção para eventos, cliques, conversões, jobs e auditoria. | Antes da fase 3 | Produto + privacidade |
| DEC-03 | Definição de conversão e mecanismo de atribuição válido para RH Cursos. | Antes da fase 3 | Produto + negócio |
| DEC-04 | Canais e gatilhos autorizados de automação no piloto. | Antes da fase 4 | Produto + proprietário |
| DEC-05 | Estratégia de isolamento comercial: dedicado, AWS do cliente ou SaaS compartilhado. | Gate de entrada da fase 6 | Produto + arquitetura |
| DEC-06 | Provedor de cobrança, planos, franquias e excedentes. | Fase 6, após validação comercial | Produto + financeiro |

## 4. Problema e usuários

O Posta já prepara campanhas e possui componentes seguros de envio, mas o operador ainda não dispõe de um ciclo operacional autônomo completo. Agendamentos reais, aprovação persistida, segmentação composta, tracking, captação e automação dependem de lacunas funcionais ou de intervenção técnica. Isso impede substituir o uso cotidiano de plataformas maduras e impede afirmar prontidão comercial.

### Usuários em ordem de prioridade

1. **Operador proprietário da RH Cursos:** configura público e conteúdo, solicita teste, aprova, agenda e acompanha campanhas.
2. **Aprovador futuro:** confere versão, audiência, remetente e momento de envio antes da liberação.
3. **Administrador operacional:** acompanha provedor, filas, reputação, backups, alertas e incidentes.
4. **Administrador de empresa cliente:** pertence à fase 6 e só entra depois dos gates de segurança, isolamento e operação.
5. **Contato destinatário:** recebe comunicação autorizada, administra preferências e exerce descadastro.

## 5. Objetivos e indicadores

### 5.1 Objetivos do produto

- Permitir que o operador conclua campanha e automação ponta a ponta pelo produto, sem comandos técnicos rotineiros.
- Tornar aprovação, agendamento, processamento e resultados estados persistidos, auditáveis e reconciliáveis.
- Evoluir contato e segmento para comportar atributos, múltiplos interesses e comportamento autorizado.
- Medir entrega e interação sem misturar aceitação do provedor, entrega, clique e conversão.
- Proteger consentimento, preferências, reputação do remetente e dados durante toda a evolução.
- Preparar comercialização somente após o piloto próprio demonstrar operação recorrente e segura.

### 5.2 Indicadores e critérios de sucesso

| ID | Indicador | Baseline verificável | Critério de saída |
| --- | --- | --- | --- |
| KPI-01 | Campanha ponta a ponta pelo painel | Agendamento real ausente | Uma campanha autorizada percorre criação, teste, aprovação, agendamento, fila e relatório sem intervenção técnica rotineira. |
| KPI-02 | Integridade do snapshot aprovado | Hash/audiência existem em artefato externo da EMA-01 | Alteração relevante invalida aprovação; envio usa exatamente versão e audiência aprovadas. |
| KPI-03 | Clareza dos estados | Aceitação e feedback existem, mas relatórios são básicos | Relatório distingue solicitado, elegível, enfileirado, processado, aceito, entregue, bounced, complained, descadastrado, clicado e convertido quando aplicável. |
| KPI-04 | Segmentação dinâmica | Uma tag principal por contato | Operador combina atributos/tags/consentimento/comportamento com contagem reproduzível e preview do público. |
| KPI-05 | Automação real | Somente simulação | Uma jornada autorizada executa gatilho, espera, condição, envio e saída com frequência controlada e trilha por contato. |
| KPI-06 | Recuperação operacional | Backup documentado; recuperação recorrente não comprovada | Backup, restauração e reconciliação de falha ambígua são ensaiados e produzem evidência datada. |
| KPI-07 | Segurança para terceiros | Bloqueada pelos achados atuais | Testes de autorização, identidade, isolamento, auditoria e abuso passam antes de qualquer cliente externo. |

Não há meta numérica de abertura, clique, conversão, SLA, entrega em caixa principal ou faturamento porque o projeto ainda não possui baseline suficiente.

## 6. Escopo por fases e gates

### Fase 1 — Ciclo completo de campanha

**Resultado:** campanha criada, testada, revisada, aprovada, agendada para transmissão real, processada e acompanhada pelo painel.

**Gate de saída:** todos os requisitos FR-001 a FR-010 e os NFRs aplicáveis possuem stories concluídas e evidência local; qualquer teste ou envio externo permanece em gate humano separado.

### Fase 2 — Contatos e segmentação

**Resultado:** contatos possuem múltiplas tags e campos autorizados; segmentos dinâmicos compostos podem ser pré-visualizados e reutilizados.

**Gate de saída:** migração preserva contatos, consentimento, status, supressões e públicos históricos; contagens e filtros são determinísticos.

### Fase 3 — Eventos, tracking e relatórios

**Resultado:** painel apresenta estados de entrega e interação com definições explícitas, privacidade configurada e exportação verificável.

**Gate de saída:** cliques, descadastros e conversões são correlacionados sem transformar aceitação em entrega nem clique em conversão.

### Fase 4 — Captação e automação real

**Resultado:** formulários, double opt-in, preferências e jornadas executáveis com controles de frequência e saída.

**Gate de saída:** uma jornada real completa é exercitada com fixtures ou destinatário especificamente autorizado e possui trilha auditável.

### Fase 5 — Operação e entregabilidade

**Resultado:** prontidão, reputação, filas, backups, restauração, espaço, erros e custos têm observabilidade e procedimentos ensaiados.

**Gate de saída:** incidentes definidos geram alertas testados; restauração e reconciliação são executadas com evidência; autenticação de domínio é conferida.

### Fase 6 — Oferta para terceiros

**Resultado:** contas, equipes, remetentes, dados, filas, webhooks, limites, cobrança e auditoria ficam isolados por organização.

**Gate de entrada:** fases 1–5 operacionais no piloto próprio, decisões DEC-02/05/06 resolvidas, revisão independente de segurança concluída e piloto comercial explicitamente autorizado.

## 7. Requisitos funcionais

### Campanha e aprovação

- **FR-001:** O sistema deve persistir uma revisão de campanha que identifique conteúdo, assunto, preheader, remetente, resposta, público, exclusões e contagem elegível.
- **FR-002:** A aprovação deve registrar o aprovador, data/hora, versão imutável da campanha e identidade do snapshot de audiência.
- **FR-003:** Qualquer alteração em conteúdo, links, remetente, resposta, segmento, exclusões ou elegibilidade deve invalidar a aprovação anterior.
- **FR-004:** O operador deve visualizar, antes de aprovar, todos os checks obrigatórios e a diferença entre público solicitado, elegível e excluído.
- **FR-005:** Teste local, teste externo, aprovação, agendamento e envio devem permanecer ações e estados distintos.
- **FR-006:** O agendamento deve aceitar fuso/offset explícito, validar instante futuro, preservar o modo de envio pretendido e exibir a data efetiva ao operador.
- **FR-007:** Imediatamente antes da criação da fila real, o sistema deve reconciliar aprovação, audiência, supressões, provedor e gates de envio; divergência deve impedir o enfileiramento.
- **FR-008:** O operador deve poder cancelar uma campanha agendada antes do início, pausar pendentes, retomar somente pendentes existentes e consultar o responsável por cada ação.
- **FR-009:** Reinício ou indisponibilidade do provedor deve preservar pendentes em estado seguro; resultados ambíguos não podem ser repetidos automaticamente.
- **FR-010:** O relatório da campanha deve mostrar cronologia e contagens consistentes por estado, mantendo o histórico da versão enviada.

### Contatos e segmentos

- **FR-011:** Um contato deve poder receber múltiplas tags sem perder status, consentimento, origem, supressão ou histórico.
- **FR-012:** Campos personalizados devem possuir nome, tipo, validação e finalidade documentada antes do uso em segmentação ou personalização.
- **FR-013:** A importação deve permitir mapear colunas para campos/tags, apresentar erros por linha e não duplicar contatos por tenant.
- **FR-014:** Segmentos dinâmicos devem combinar condições `todas`, `qualquer` e exclusões sobre dados autorizados do contato e eventos suportados.
- **FR-015:** O operador deve pré-visualizar quantidade e amostra controlada do segmento, com explicação das condições e momento do cálculo.
- **FR-016:** Um snapshot de audiência aprovado deve preservar a lista reconciliada mesmo que o segmento dinâmico mude depois da aprovação; nova execução exige nova reconciliação/aprovação.
- **FR-017:** Descadastro, complaint, bounce permanente e supressão administrativa devem prevalecer sobre tags, segmentos, importações e automações.

### Eventos, tracking e relatórios

- **FR-018:** O sistema deve registrar separadamente submissão, aceitação pelo provedor, entrega, bounce, complaint, descadastro, clique e conversão.
- **FR-019:** Links rastreados devem redirecionar apenas para destinos HTTP(S) previamente validados e associados à versão enviada.
- **FR-020:** O contato deve poder exercer descadastro em um clique e pelo link visível; ambos devem atualizar supressão e cancelar pendentes aplicáveis.
- **FR-021:** Conversões só devem ser registradas a partir de evento e regra de atribuição definidos; ausência de integração não pode ser exibida como zero confirmado.
- **FR-022:** Relatórios devem permitir filtrar e exportar métricas e contatos por campanha/estado respeitando tenant, papéis e minimização de dados.
- **FR-023:** Métricas sujeitas a ruído, privacidade de clientes de email ou automação devem ser identificadas como tais na interface e documentação.

### Captação, preferências e automação

- **FR-024:** Formulários públicos devem registrar fonte, finalidade, versão do consentimento e prova do evento de inscrição.
- **FR-025:** Double opt-in deve manter o contato pendente até confirmação válida e impedir envios de marketing durante a pendência.
- **FR-026:** A central de preferências deve permitir atualizar interesses autorizados e descadastrar o contato sem exigir conta.
- **FR-027:** Uma automação deve possuir versão, estado rascunho/ativa/pausada/encerrada, gatilho, passos, condições, saídas e público aplicável.
- **FR-028:** Execuções devem manter estado por contato e garantir que o mesmo evento não crie etapas duplicadas indevidas.
- **FR-029:** Esperas devem sobreviver a reinícios e respeitar fuso, cancelamento, supressão, alterações de consentimento e limites de frequência.
- **FR-030:** Antes de cada envio automatizado, o sistema deve revalidar elegibilidade, frequência, aprovação da automação, provedor e gate administrativo.
- **FR-031:** O operador deve visualizar a trilha de execução, causa de entrada/saída, passo atual e falha por contato, com dados protegidos.

### Operação, entregabilidade e futura camada SaaS

- **FR-032:** O painel operacional deve mostrar prontidão do provedor, autenticação do domínio, quota/taxa, filas, falhas, backups, armazenamento, bounces e complaints com momento da última verificação.
- **FR-033:** Alertas devem possuir condição, severidade, destinatário operacional, deduplicação e procedimento associado, e devem ser testáveis sem provocar envio de campanha.
- **FR-034:** O sistema deve oferecer procedimento auditável para reconciliar resultados ambíguos antes de permitir decisão de reprocessamento.
- **FR-035:** Backup e restauração devem preservar esquema, dados, fila, supressões, aprovações e auditoria; o ensaio deve registrar integridade e objetivo de recuperação medido.
- **FR-036:** Antes de clientes externos, o sistema deve oferecer verificação de email, recuperação segura, revogação de sessão, MFA administrativo, convites e papéis mínimos de proprietário, criador, aprovador e operador.
- **FR-037:** Cada organização externa deve possuir isolamento de contatos, conteúdo, remetentes, credenciais, filas, webhooks, relatórios, exportações, logs e backups.
- **FR-038:** Remetentes/domínios devem ser autorizados por organização e não podem usar a identidade de outra empresa.
- **FR-039:** Quotas, limites de velocidade, bloqueio de abuso e suspensão devem operar por organização e proteger a reputação compartilhada.
- **FR-040:** Medição de uso, plano, franquia, excedente, estado de assinatura e eventos de cobrança devem ser auditáveis antes de qualquer cobrança real.
- **FR-041:** Operações administrativas sensíveis e acessos de suporte devem gerar auditoria com ator, tenant, ação, alvo, horário e resultado.
- **FR-042:** Titulares e administradores autorizados devem possuir fluxos definidos de exportação, correção, retenção e exclusão compatíveis com a política aprovada.

## 8. Requisitos não funcionais

- **NFR-001 — Segurança:** toda rota privada deve derivar tenant e permissões da identidade autenticada; testes negativos devem cobrir IDs, exports, jobs, eventos, arquivos e ações administrativas.
- **NFR-002 — Fail closed:** ausência, expiração ou divergência de aprovação, consentimento, provedor, remetente ou gate deve impedir envio.
- **NFR-003 — Idempotência:** mutações de fila, eventos e automações devem possuir identidade estável e comportamento documentado contra duplicidade.
- **NFR-004 — Consistência:** contagens do painel e exportações devem derivar dos mesmos estados canônicos e informar data/hora da leitura.
- **NFR-005 — Disponibilidade segura:** reinícios não podem transformar automaticamente estado incerto em nova tentativa de transmissão.
- **NFR-006 — Privacidade:** coleta e retenção devem ser mínimas, finalidades documentadas e eventos sensíveis protegidos de logs e exports indevidos.
- **NFR-007 — Observabilidade:** logs, métricas e alertas devem correlacionar tenant, campanha/automação, job e provedor sem registrar segredo ou conteúdo desnecessário.
- **NFR-008 — Recuperação:** mudanças de esquema e releases devem ter backup consistente, procedimento documentado de contenção e recuperação forward, e restauração ensaiável em cópia. Restauração recupera dados de um ponto identificado; correção forward aplica uma versão corretiva compatível após diagnóstico e testes. Nenhuma delas comprova retorno à release anterior.
- **NFR-009 — Capacidade:** cada fase deve declarar e testar limites de contatos, destinatários, segmentos, jobs, eventos e automações antes de ampliar os limites publicados.
- **NFR-010 — Desempenho:** operações grandes não devem bloquear indefinidamente login, descadastro, webhook ou controle da fila; metas numéricas serão definidas pela arquitetura com baseline medido.
- **NFR-011 — Acessibilidade:** fluxos críticos do painel devem manter navegação por teclado, nomes acessíveis, contraste e feedback de erro verificados.
- **NFR-012 — Compatibilidade:** contatos, supressões, campanhas, jobs, eventos e configurações existentes devem permanecer legíveis após migrações.
- **NFR-013 — Testabilidade:** cada story deve possuir verificação local/CLI antes da UI, testes relevantes, build e evidência proporcional ao risco.
- **NFR-014 — Auditabilidade:** aprovação, alteração de versão, agendamento, pausa, retomada, cancelamento, exportação e mudança de configuração devem ser rastreáveis.
- **NFR-015 — Configuração:** segredos permanecem fora do código e do banco de negócio; credenciais temporárias e menor privilégio são preferidos.
- **NFR-016 — Documentação:** documentos devem distinguir implementação local, testes, configuração, publicação, prontidão do provedor, execução e resultado real.

## 9. Requisitos de compatibilidade

- **CR-001:** Manter contratos existentes até que consumidores e UI sejam migrados; alterações incompatíveis exigem versão ou migração coordenada.
- **CR-002:** Introduzir migrações formais e versionadas sem substituir ou reexecutar o bootstrap do banco operacional; reversão física somente onde explicitamente segura e validada, preservando histórico e sem alterar checksums aplicados. A estratégia operacional é recuperação forward conforme CR-008.
- **CR-003:** Preservar permanentemente supressões e resultados históricos durante mudanças em tags, segmentos e campos.
- **CR-004:** Manter o piloto RH Cursos, remetente e integração SES/SNS atuais utilizáveis durante a evolução, sem ampliar autorização de envio.
- **CR-005:** Conservar a distinção entre teste local, teste externo, campanha real e automação; nenhum modo pode herdar autorização de outro.
- **CR-006:** Novas telas e estados devem usar os padrões visuais e de acessibilidade existentes, com termos operacionais consistentes.
- **CR-007:** Webhooks e links públicos de descadastro devem continuar disponíveis sem sessão, protegidos por assinatura/token e limites apropriados.
- **CR-008:** Para o uso proprietário, recuperar incidentes por correção forward compatível, mantendo versão efetivamente aplicada, ledger, checksums e histórico; exigir contenção comprovada, tratamento de chamadas incertas, backup íntegro com manifesto, restauração em cópia e validação antes de qualquer retomada. Se a correção não for segura ou viável, manter contenção e recorrer a recuperação isolada e decisão operacional específica. Retorno à release anterior não é exigido nem considerado comprovado. [Decisão: ADR-006](../architecture/decisions/ADR-006-recuperacao-forward.md).

## 10. Restrições e políticas fixas

- **CON-001:** Não enviar campanhas nem testes externos sem autorização específica para aquele envio.
- **CON-002:** Não alterar `SEND_ENABLED` ou `TEST_SEND_ENABLED` como efeito de desenvolvimento, teste local, aprovação ou publicação.
- **CON-003:** Não publicar, contratar serviços, aumentar gasto ou abrir cadastro comercial sem gate humano correspondente.
- **CON-004:** Aprovação de conteúdo/audiência e habilitação administrativa do provedor são decisões independentes.
- **CON-005:** Aceitação pelo SES/SMTP não prova entrega; entrega não prova leitura; clique não prova conversão ou venda.
- **CON-006:** Resultado ambíguo nunca autoriza retentativa automática.
- **CON-007:** Os dados existentes pertencem ao usuário; alterações devem preservar o banco e evitar reimportações ou bootstraps acidentais.
- **CON-008:** A fase 6 não pode ser iniciada pela simples presença de campos `tenant`; isolamento precisa ser comprovado por toda a superfície.
- **CON-009:** Requisitos comerciais, jurídicos, preços e métricas ainda não validados permanecem hipóteses ou decisões pendentes.

## 11. Fluxos críticos

### 11.1 Campanha

`Rascunho → revisão → teste opcional autorizado → snapshot → aprovação → agendamento → reconciliação pré-fila → fila → processamento → eventos → relatório`

Saídas de exceção: invalidação da aprovação, cancelamento antes da fila, pausa, supressão, falha conhecida, resultado ambíguo e reconciliação manual.

### 11.2 Automação

`Rascunho → revisão/aprovação → ativação administrativa → evento elegível → execução por contato → espera/condição → revalidação → envio → evento/saída`

Saídas de exceção: descadastro, perda de consentimento, limite de frequência, pausa, versão encerrada, falha ou supressão.

### 11.3 Contato

`captado/importado → consentimento pendente ou confirmado → inscrito → preferências/segmentos → eventos → descadastrado/suprimido → retenção mínima`

## 12. Interface e experiência

O fluxo principal deve continuar reconhecível: público, remetente, assunto/preheader, design, revisão e envio. As novas superfícies mínimas são:

- revisão com snapshot e motivos de bloqueio;
- aprovação e histórico de invalidação;
- agendamento real com fuso e modo explícitos;
- relatório por estado, eventos e cronologia;
- contato com tags, campos, consentimento e preferências;
- construtor de segmento composto com preview;
- automação com versões, ativação e trilha;
- operação com prontidão, filas, reputação, alertas e recuperação.

Erros devem indicar o que falhou, o efeito sobre o envio e a ação segura possível. Estados ausentes ou não consultados devem aparecer como “não verificado”, não como zero.

## 13. Direção técnica para arquitetura

Este PRD não seleciona tecnologias novas. A arquitetura deve resolver, com evidência:

- mecanismo de migração e versão do esquema;
- snapshots imutáveis de conteúdo/audiência e ledger de aprovação/auditoria;
- agendamento real resiliente e separação futura entre API e workers;
- modelo de múltiplas tags, campos, segmentos e eventos;
- identidade/idempotência de jobs, eventos e execuções de automação;
- tracking e conversão com privacidade e validação de destino;
- observabilidade e reconciliação de resultados ambíguos;
- caminho incremental entre SQLite no piloto, ambiente dedicado e eventual banco/fila compartilhados;
- autorização por papel e isolamento por tenant em profundidade;
- recuperação forward e compatibilidade do banco operacional existente, com restauração em cópia verificável.

### Riscos principais

| Risco | Consequência | Mitigação exigida |
| --- | --- | --- |
| Migração direta sobre SQLite operacional | Perda ou corrupção de base/fila | Backup consistente, restauração em cópia, migração e correção forward ensaiadas, verificação e contenção. |
| Aprovação desacoplada do payload efetivo | Envio diferente do aprovado | Snapshot/hash e reconciliação atômica antes da fila. |
| Retentativa de estado ambíguo | Email duplicado | Idempotência, reconciliação e gate manual. |
| Tracking irrestrito | Privacidade, URLs abusivas e métricas enganosas | Política, validação, consentimento/finalidade e definições explícitas. |
| Automação sem limites | Frequência excessiva ou envio após descadastro | Revalidação em cada passo e limites por contato. |
| Tenant apenas lógico | Vazamento entre clientes | Defesa em profundidade e testes cruzados por superfície. |
| Expansão prematura para SaaS | Risco operacional e comercial | Gates das fases e piloto dedicado antes da abertura. |

## 14. Estrutura de épicos

São seis épicos dependentes, pois cada fase entrega valor e um gate próprio, enquanto a fase comercial depende explicitamente das anteriores:

1. **E1 — Campanha ponta a ponta:** aprovação persistida, agendamento real, processamento seguro e relatório.
2. **E2 — Contatos e segmentação dinâmica:** múltiplas tags, campos, migração e filtros compostos.
3. **E3 — Eventos e resultados:** tracking responsável, conversão definida, relatórios e exportações.
4. **E4 — Captação e automação:** formulários, double opt-in, preferências e jornadas reais.
5. **E5 — Operação e entregabilidade:** alertas, reputação, reconciliação, backup e recuperação.
6. **E6 — Plataforma para terceiros:** identidade, papéis, isolamento, quotas, cobrança, auditoria e dados.

A decomposição detalhada pertence ao Scrum Master. Cada story deve indicar FR/NFR/CON atendidos, dependências, migração, recuperação forward, teste local e evidência de conclusão; reversão física, se declarada, requer demonstração própria e não substitui recuperação forward.

## 15. Não objetivos

- Reproduzir todo o catálogo de Brevo ou Mailchimp.
- Adicionar SMS, WhatsApp, chat, CRM de vendas, redes sociais, anúncios ou IA generativa neste programa.
- Prometer entrega em caixa principal, taxa de abertura, conversão, venda ou disponibilidade sem medição.
- Abrir cadastro público ou aceitar bases de terceiros antes da fase 6.
- Definir preço final, SLA ou contrato sem validação comercial, operacional e jurídica.
- Executar campanhas, testes externos ou migrações de produção como parte da elaboração deste PRD.
- Reescrever todo o produto ou trocar tecnologias sem decisão arquitetural rastreada.

## 16. Critérios globais de conclusão

O programa só pode ser considerado concluído quando:

1. Um operador configura e executa pelo painel uma campanha autorizada ponta a ponta sem intervenção técnica rotineira.
2. Uma automação autorizada executa gatilho, espera/condição, envio e saída com trilha por contato.
3. Relatórios distinguem estados de processamento, provedor, entrega, interação, descadastro e conversão.
4. Migrações, isolamento, autorização, observabilidade, backup, restauração e reconciliação possuem verificação proporcional ao escopo.
5. A documentação descreve precisamente o que foi implementado, testado, configurado, publicado e observado em operação.
6. Nenhum gate humano ou restrição CON-001 a CON-009 foi contornado.

## 17. Handoff

- **Product Owner:** validar prioridade, não objetivos e decisões pendentes.
- **Architect:** produzir arquitetura incremental e decisões para E1, começando por snapshots/aprovação, migração e agendamento real.
- **Scrum Master:** decompor E1 em stories pequenas, sequenciais e verificáveis; depois decompor os demais épicos conforme seus gates de entrada.
- **QA:** definir mapa de evidências por requisito e critérios negativos de segurança/estado.
- **DevOps:** participar apenas quando houver story autorizada de versionamento, CI, infraestrutura ou publicação.

Nenhuma story deve implementar transmissão externa ou alterar gates de produção sem autorização humana específica adicional.
