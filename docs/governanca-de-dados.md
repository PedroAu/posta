# Governança de dados do piloto

Referência operacional de 19/10/2026, baseada no código local e nos registros do piloto. Distingue controles implementados de decisões ainda necessárias. Não é parecer jurídico nem declaração de conformidade com a LGPD. Não define prazos legais, bases legais ou contratos sem avaliação específica. [Estado do projeto](estado-do-projeto.md).

## Responsabilidades

O proprietário da RH Cursos decide finalidade, público, conteúdo, acesso e autorizações do piloto. O operador técnico executa manutenção no escopo autorizado e guarda evidências. Pedidos/respostas seguem a caixa habitual informada pelo proprietário; não há central de solicitações na Posta. Antes de atender terceiros, formalizar papéis, responsabilidades contratuais, canais e prazos com revisão adequada.

## Inventário mínimo

| Dados | Local/finalidade | Controle e limitação |
|---|---|---|
| Usuário, email, nome e hash de senha | `users`, autenticação | Hash scrypt; sem MFA, recuperação ou papéis |
| Sessões e expiração | `sessions` | Cookie HttpOnly; token em texto no banco, validade de sete dias, sem limpeza automática de expirados |
| Empresa, endereço, remetente/resposta | `tenants.settings` | Contexto do workspace e rodapé; conferir dados reais |
| Nome, email, tag, status, consentimento, origem, criação | `contacts` | Consentimento booleano e origem textual não guardam toda a prova de autorização |
| Email cancelado e data | `suppressions` | Mantido após exclusão/reimportação para impedir novo envio |
| Conteúdo e destinatário por mensagem, token, provider_id, erro | `jobs` | HTML individual pode conter dados pessoais; token autoriza descadastro; sem expurgo automático |
| Identificadores de eventos e feedback | `provider_events`, `job_feedback` | Correlação, deduplicação e supressão; não há métricas reais de leitura/clique |
| Campanhas, segmentos, modelos e jornadas | `entities` | Escopo por tenant na aplicação; sem defesa de tenant no banco |
| CSVs, planilha, classificação e mapas históricos | `data/imports/` e fonte privada | Dados fora do fluxo normal de backup do SQLite; preservar acesso restrito e inventariar cópias |
| Evidências e logs | `docs/evidence/`, containers, registros operacionais | Podem conter IDs, emails, capturas e tokens; revisão antes de compartilhar |
| Backups | Diretório privado do host e S3 | Cópia integral com dados pessoais; retenção técnica não define política completa de dados |

Os templates declaram infraestrutura AWS em us-east-2; imagens externas e entrega ao provedor/destinatário também envolvem fluxos externos. Mapear destinatários de dados e condições aplicáveis antes de ampliar uso; não presumir que armazenamento local do desenvolvimento elimina esses fluxos.

## Entrada e consentimento

Antes da importação, registre origem, finalidade, data da declaração/autorização, responsável, arquivo/hash, quantidade e referência à evidência privada. Não invente a data de consentimento individual: `created` é data de criação do contato, não a data da autorização original.

O importador exige `consent:true` e grava origem Importação CSV. Isso representa a declaração de quem importa e não verifica o formulário original. Ser cliente/aluno, aparecer em proposta ou constar em histórico comercial não é prova automática de autorização para toda comunicação.

A [importação de 19/10](../data/imports/historico-20261019/resultado.md) registra consentimento confirmado pelo proprietário e classificação por histórico. A tag é uma seleção operacional de um tema principal; não permite afirmar contratação, presença, interesse atual ou autorização de uma nova finalidade.

## Acesso e compartilhamento

Mantenha dados, backups e evidências em armazenamento privado com acesso mínimo. `.gitignore`/`.dockerignore` ajudam a excluir arquivos de pacotes, mas não são controle de permissão nem auditoria. Não anexar bases, tokens ou cópias de banco a chamados públicos. A pasta de dados de desenvolvimento ainda exige conferência de permissões conforme [achado SEC-05](security-analysis-20261015.md#sec-05--arquivo-sqlite-local-legível-por-outros-usuários-do-computador).

Para compartilhar diagnóstico, prefira contagens, requestId, data e descrição sanitizada. Restrinja a lista de pessoas com acesso SSM/AWS; o ambiente não tem gestão de equipe na aplicação. Registre concessão e revogação administrativamente até existir controle técnico apropriado.

## Solicitação de cancelamento, acesso, correção ou exclusão

1. Registre o pedido e verifique a identidade de forma proporcional por canal conhecido, sem pedir dados excessivos. Confirme workspace e endereço correto antes de qualquer ação.
2. Para cancelamento de comunicação, use o link individual ou ação de cancelar inscrição. Confira status e supressão. Excluir o contato também suprime, mas **não apaga histórico, jobs, eventos nem backups**.
3. Para acesso, a exportação da tela entrega somente contatos filtrados com nome/email/tag/status; não é exportação integral dos dados de uma pessoa. Complemente o levantamento técnico autorizado sobre registros relacionados antes de responder.
4. Para correção de nome/tag, a versão publicada em 19/10 permite edição individual e tags em lote com detecção de conflito, preservando status/consentimento/supressões. Não altera email nem dados do histórico já enfileirado. Alterar email ainda exige procedimento específico e revisão dos vínculos; reimportar duplicado não atualiza cadastro. A [publicação de 19/10](publicacao-fila-contatos-20261019.md) confirmou esses controles e a aplicação das 305 tags, preservando os demais campos e supressões.
5. Para exclusão integral ou restrição de tratamento, levante todas as cópias e retenções, defina o escopo com o responsável e revise o plano. Não há endpoint de expurgo integral. Não prometer eliminação total após clicar Excluir.
6. Registre decisão, execução, verificação e resposta. Respostas externas só são enviadas quando autorizadas; este procedimento não envia mensagens.

Preservação mínima para impedir novos envios e eventual eliminação precisam de decisão documentada. Não remover supressão para permitir reimportação. Depois de restauração, reconciliar cancelamentos posteriores ao backup antes de retomar qualquer envio.

## Retenção: existente versus pendente

| Categoria | Comportamento existente | Decisão/implementação pendente |
|---|---|---|
| Sessão | Expira em sete dias; registro permanece | Limpeza, revogação global e armazenamento de hash |
| Contatos e supressões | Sem expiração automática; exclusão mantém supressão | Política por finalidade e procedimento de revisão |
| Jobs, HTML e eventos | Sem expurgo automático | Prazo aprovado, dependências e rotina testada |
| Backups do host | Sete dias locais; S3 atuais após 30 dias e versões não atuais após um dia, conforme templates | Conferir execução, requisitos e efeitos em restauração; não declarar exclusão imediata |
| Arquivos de importação, fontes e mapas | Arquivos privados separados, sem limpeza automática documentada | Responsável, cópias, proteção e destino após validação |
| Logs/evidências/releases | Rotação de logs por tamanho; sem política unificada de retenção | Classificação, acesso, prazo e descarte verificável |

O proprietário deve aprovar uma matriz de finalidade, responsável, acesso, prazo, exceções, método de descarte e prova de execução antes de ampliar operação. Os campos pendentes não são preenchidos com números arbitrários nesta documentação. Mudanças de retenção exigem implementação e teste; a política escrita não altera banco/S3.

## Incidente com dados

Preserve evidências e contenha o acesso/envio conforme [recuperação e incidentes](recuperacao-e-incidentes.md). Registre fatos conhecidos, dados potencialmente afetados, intervalo e medidas tomadas, distinguindo hipótese de confirmação. Avaliação de comunicação a pessoas/autoridades, destinatários e prazos depende do caso e de orientação aplicável; não há notificações automáticas implementadas.
