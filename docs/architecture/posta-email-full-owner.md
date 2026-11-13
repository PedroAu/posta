# Posta Email Full — arquitetura para o proprietário

**Data:** 2026-11-03  
**Estado:** direção arquitetural proposta; não representa implementação ou implantação  
**Escopo confirmado:** recursos completos de email marketing para o proprietário. SMS, WhatsApp, cobrança e abertura comercial não integram esta etapa.

## Referências e fronteira

Esta direção complementa, sem substituir, o [PRD existente](../product/posta-core-parity-prd.md), a [arquitetura brownfield](posta-core-parity-architecture.md) e o [backlog](../stories/README.md). A comparação usa recursos publicamente descritos em [Brevo Marketing Platform](https://www.brevo.com/products/marketing-platform/), [segmentos Brevo](https://help.brevo.com/hc/en-us/articles/8423408941330-Use-segments-contact-management-email-campaigns-automations), [Mailchimp Premium](https://mailchimp.com/pricing/premium-details/), [campanhas Mailchimp](https://mailchimp.com/help/getting-started-with-campaigns/) e [primeiros passos Locaweb](https://www.locaweb.com.br/ajuda/wiki/veja-os-primeiros-passos-email-marketing/). Recursos de produtos mudam, dependem do plano e não constituem uma especificação exaustiva nem garantia de paridade literal.

## Visão e capacidades

Uma conta proprietária deve acessar contatos, campanhas, automações, relatórios e configuração operacional em um único painel. A implantação existente e os dados da RH Cursos permanecem o ponto de partida. O plano atual de seis fases continua válido; os itens avançados abaixo são candidatos a requisitos e precisam de critérios, stories e verificação antes de serem declarados entregues.

| Área | Alvo para a conta proprietária | Situação de referência |
| --- | --- | --- |
| Contatos | Importação mapeada, deduplicação, múltiplas tags, atributos tipados, segmentos compostos, exclusões e histórico de consentimento | CSV e tag principal existentes; evolução no Epic 2 |
| Composição | Modelos, blocos, conteúdo personalizado, prévia, teste e biblioteca reutilizável; importação HTML segura a definir | Editor e prévia existentes; recursos avançados a especificar |
| Campanhas | Revisão, versão e audiência aprovadas, agendamento real, processamento idempotente, pausa/cancelamento e resultados | Stories 1.1–1.5 Draft; agendamento atual é local/simulado |
| Experimentos | A/B e multivariado de assunto/conteúdo/remetente, critérios de seleção, amostras sem sobreposição e registro do vencedor | Candidato novo inspirado em Mailchimp Premium; depende de campanhas versionadas e métricas confiáveis |
| Captação | Formulários, double opt-in e central de preferências com prova de consentimento | Epic 4; não implementado no baseline |
| Jornadas | Gatilhos, espera durável, condições, frequência, saída e execução idempotente por contato | Simulação existente; execução real no Epic 4 |
| Métricas | Estados separados de aceitação, entrega, bounce, complaint, descadastro, clique e conversão; exportação autorizada e qualidade da medição | Feedback SES parcial; tracking e relatórios avançados no Epic 3 |
| Entregabilidade | Verificação de identidade e DNS, estado do provedor, quotas, reputação, supressões, alertas e reconciliação | Diagnóstico SES e controles existentes; operação completa no Epic 5 |
| Integração | API e webhooks autenticados com idempotência, controle de versões, limites e auditoria | Candidato novo; contratos e consumidores ainda precisam ser definidos |
| Proteção da conta | Recuperação de conta, MFA do administrador, sessões revogáveis e auditoria das ações sensíveis | Recursos necessários mesmo para uso proprietário; especificar sem depender de abertura comercial |

Recursos Enterprise como múltiplas marcas, SSO, IP dedicado e serviços humanos de onboarding não são presumidos. A seleção de planos comerciais, serviços de terceiros e limites reais fica fora desta decisão.

## Arquitetura lógica

```text
Painel proprietário
  → API autenticada e contratos operacionais
    → contatos/consentimento → segmentos → snapshot de audiência
    → campanhas/versionamento → aprovação → agenda → fila → adaptador SES/SMTP
    → eventos normalizados → relatórios e experimentos
    → jornadas duráveis → elegibilidade → mesma fila e controles
    → observabilidade, auditoria, backup e recuperação
```

Cada transmissão deve reconciliar o conteúdo e a audiência aprovados com consentimento, supressões, estado do provedor e gates administrativos. Aceitação pelo provedor, entrega e interação são eventos diferentes. Falha ambígua não pode gerar reenvio automático. Automação usa os mesmos controles de campanha, sem uma rota alternativa que os contorne.

## Ordem de evolução e gates

1. **Fundação:** concluir revisão independente e QA da Story 0.1. A implementação local de migrações não autoriza aplicação no banco operacional.
2. **Campanha confiável:** executar 1.1–1.5 na ordem das dependências; demonstrar fluxo completo com provedor simulado, incluindo reinício, invalidação de aprovação e cancelamento.
3. **Audiência e medição:** decompor Epics 2 e 3 em stories; preservar histórico e supressões; definir retenção e conversão antes de coletar novos eventos.
4. **Captação e automação:** implementar formulários, preferências e jornadas duráveis; demonstrar execução sintética e limites de frequência.
5. **Full avançado:** especificar testes A/B/multivariados, integrações e segurança da conta proprietária, priorizando o que for viável após dados e métricas confiáveis.
6. **Operação:** ensaiar backup/restauração, monitoramento, incidentes e autenticação de domínio. Testes externos, envio, publicação e despesas dependem dos gates humanos já definidos.

Cada story deve ter contrato verificável, testes proporcionais, lint, typecheck, testes e build, além de revisão e evidência. A escolha de banco gerenciado, fila distribuída ou novos provedores requer análise de capacidade, compatibilidade e custos; não é aprovada por este documento.

## Critério de conclusão

O proprietário consegue importar e segmentar contatos, preparar e aprovar campanhas, testar, agendar, acompanhar resultados confiáveis e criar uma jornada completa pelo painel. Experimentos e integrações incluídos no escopo têm testes próprios; segurança, observabilidade, supressões e restauração são demonstradas. A documentação distingue código local, implantação, configuração, teste externo e operação real. O conjunto exato de recursos avançados será detalhado nas stories, sem prometer equivalência integral aos catálogos mutáveis dos fornecedores.
