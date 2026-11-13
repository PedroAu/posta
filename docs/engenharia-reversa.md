# Posta: engenharia reversa funcional

> Referência histórica do desenho inicial de 11/10/2026. A implantação SES/HTTPS e o teste real foram posteriores; o escopo implementado está na [arquitetura](brownfield-architecture.md) e no [estado consolidado](estado-do-projeto.md). Links externos desta pesquisa não foram revalidados na revisão documental de 19/10.

Pesquisa em 11/10/2026, baseada em documentação pública. Não houve acesso ao código proprietário nem aos painéis autenticados. Posta é o nome provisório da implementação independente.

## Referências e decisões

| Capacidade observada                                           | Fonte primária                                                                           | Implementação                                                               |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Campanha organizada por remetente, público, assunto e conteúdo | https://help.brevo.com/hc/en-us/articles/4413566705298-Create-and-send-an-email-campaign | Compositor com etapas e revisão                                             |
| Contatos, campanhas, modelos e relatórios                      | https://mailchimp.com/help/getting-started-with-mailchimp/                               | Navegação persistente e entidades próprias                                  |
| Segmentos calculados e exclusão de bloqueados                  | https://mailchimp.com/help/create-and-send-to-a-segment/ e guia de campanha Brevo acima  | Segmentos por tag; somente inscritos com consentimento e sem supressão      |
| Modelos reutilizáveis e conteúdo em blocos                     | Guia de campanha Brevo acima                                                             | Editor próprio com título, texto, imagem, botão e divisor                   |
| Jornadas com gatilho e etapas                                  | https://mailchimp.com/help/about-marketing-automation-flows/                             | Designer e simulação local; execução automática real fica fora desta versão |

## Contrato de interface

Ferramenta operacional para criar campanhas com poucas decisões por etapa. Interface em português; navegação lateral; painel de desempenho; ação principal Nova campanha. Tom calmo, tipografia legível, ameixa escuro, amarelo quente e fundo marfim. Público confirmado em 11/10/2026: uso próprio na primeira fase. O modelo de dados separa espaços por organização e sessões por usuário e permite evolução posterior. Viewports: 1440x900 e 390x844.

Estados: carregamento com indicação; vazio com ação de criação; erro preserva formulário e oferece tentativa; parcial identifica dados demonstrativos/provedor ausente; sucesso usa feedback; permissão usa login e isolamento de organização.

## Arquitetura e limites

React/TypeScript + Express + SQLite local (Node 22.13+). Sessões opacas em cookies HttpOnly e SameSite; senhas com scrypt; consultas parametrizadas e escopo de organização. Conteúdo estruturado é renderizado no servidor com escape de texto e URLs HTTP(S). CSV com validação, deduplicação e consentimento explícito. Supressões sobrevivem à exclusão e reimportação.

Fila persistente por destinatário, agendamento de simulação local, caixa local e adaptador SMTP opt-in. Dados demonstrativos são marcados. Aceitação SMTP não significa entrega na caixa de entrada. Não são fabricadas aberturas ou cliques reais. Falhas SMTP de resultado incerto exigem revisão manual antes de reenvio.

Para SaaS público ainda são necessários: infraestrutura, HTTPS, banco gerenciado/backups, convites e papéis, recuperação de senha, cobrança, quota por plano, operação de filas distribuídas, webhooks autenticados de entrega/bounce/complaint, verificação DNS de domínio, revisão de privacidade e execução real de automações. Esta versão é um MVP local funcional, sem alegação de paridade integral com Mailchimp/Brevo.

Prioridade da primeira fase: configurar o workspace do proprietário, o domínio e o provedor de envio; validar um teste autorizado; preparar a base e a primeira campanha; conectar eventos de entrega e tratar falhas. Hospedagem com HTTPS e backups entram na preparação operacional. Planos, cobrança e cadastro de empresas clientes ficam para depois.
