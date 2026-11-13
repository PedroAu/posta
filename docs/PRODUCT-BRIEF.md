# Posta: opções de comercialização

> Brief de alternativas comerciais de 13/10, revisado documentalmente em 19/10/2026. Hipóteses comerciais não foram validadas nesta revisão. O uso próprio segue prioritário; [estado consolidado](estado-do-projeto.md) e [governança de dados](governanca-de-dados.md).

Avaliação de 13/10/2026. Documento de decisão, sem alteração da infraestrutura, do DNS ou da autorização de envio. As recomendações comerciais são hipóteses para validação com clientes.

**Decisão posterior do proprietário:** começar o piloto pela própria RH Cursos, antes de envolver empresas externas. A operação desse piloto está em [Piloto RH Cursos](piloto-rh-cursos.md). As opções comerciais abaixo permanecem como caminhos para uma etapa futura.

**Estado posterior à avaliação:** DNS e HTTPS publicados e assinatura SES/SNS confirmada em 13/10/2026. O diagnóstico da role EC2 passou nas consultas e na conexão dos eventos. O acesso de produção SES foi aprovado em 13/10/2026, com cota de 50.000 destinatários por 24 horas e taxa máxima de 14 por segundo; o envio na Posta continua desabilitado. O login proprietário, uma prévia local e um teste externo restrito com entrega ao servidor de destino foram conferidos em registros de 13/10. A base teve importação posterior em 19/10; consulte o [estado consolidado](estado-do-projeto.md).

## Recomendação

Para uma futura fase comercial, após os critérios de entrada, considerar um piloto pago e assistido para 3–5 empresas de cursos, treinamento ou consultoria, com ambientes e remetentes separados. Cobrar implantação e mensalidade; definir se o envio será contratado diretamente pelo cliente ou incluído com franquia. Evoluir para SaaS compartilhado somente depois de comprovar uso recorrente, disposição a pagar, margem e operação segura.

**Hipótese para a fase comercial:** validar interesse e preparar um piloto controlado depois do piloto próprio; não abrir cadastro e contratação públicos nesta fase. O piloto exige concluir as pendências operacionais e de segurança abaixo antes de receber bases reais de terceiros.

## Base técnica e evidências do piloto

A leitura direcionada de `README.md`, `server/app.mjs`, `server/db.mjs`, `server/provider.mjs` e dos registros de implantação mostra:

- React/TypeScript, API Express, SQLite e um único worker por banco.
- Contatos, segmentos, campanhas, modelos, importação CSV, consentimento registrado, descadastro e supressões.
- Identificação de organização nas tabelas e consultas, sessões com cookies HttpOnly/SameSite, hash de senha com scrypt e limitação de requisições.
- Provedor SES configurado globalmente para o proprietário e remetente fixo. Organizações na aplicação não são tenants do SES.
- Designer de automações com simulação; jornadas não executam envios reais.
- Ausência de cobrança, papéis de equipe, recuperação de senha e verificação de email implementados para uso comercial.

A implantação documentada tem um proprietário, host AWS com administração SSM e role sem chaves estáticas, armazenamento criptografado e backup privado com restauração de integridade conferida. DNS público, HTTPS e assinatura SNS foram concluídos em 13/10; o SES saiu do sandbox, enquanto campanhas para a base permaneceram desabilitadas no último registro específico. Isso não comprova prontidão comercial nem substitui uma avaliação independente de segurança.

O teste de 15 mil contatos validou importação e criação de fila com dados fictícios e AWS simulada; não mediu entrega, operação simultânea de clientes ou disponibilidade. A estimativa de US$ 35/mês aprovada pertence à implantação de uso próprio e não é orçamento de um SaaS.

## Formas de vender

| Opção | O que o cliente compra | Cobrança possível | Implicação operacional |
|---|---|---|---|
| Serviço assistido | Plataforma e ajuda para configurar e operar campanhas | Implantação + mensalidade; operação de campanhas em pacote separado | Validação mais próxima, mas exige horas de atendimento e aprovação do cliente para cada disparo |
| Plataforma dedicada | Instalação reservada à empresa, hospedada por você | Implantação + mensalidade de licença, hospedagem e suporte | Separação mais simples; cada ambiente requer atualizações, backup e monitoramento |
| SaaS compartilhado | Acesso por assinatura, com organizações isoladas | Mensalidade + franquia de envios + excedente autorizado | Melhor economia de escala; maior exigência de isolamento, cobrança e controle de abuso |
| Cliente com AWS própria | Uso da Posta conectado ao SES na conta do cliente | Licença/mensalidade + implantação; cliente paga AWS diretamente | Menor exposição à fatura e à conta SES compartilhada; configuração e suporte mais trabalhosos |
| Marca da agência (white label) | Plataforma com identidade própria e gestão de vários clientes | Licença da agência + cobrança por cliente/volume + personalização | Exige hierarquia de acesso, auditoria, suporte e limites de customização bem definidos |

Essas opções se combinam. Por exemplo, o piloto pode ser assistido, dedicado e usar a AWS do cliente. White label é uma forma de distribuição e marca; não define a arquitetura nem assegura isolamento.

## Segurança e aplicação por modelo

**Ambientes separados.** Aplicação, banco, fila, credenciais/role e backups separados por cliente. Para maior separação de cota e conta de envio, usar contas AWS distintas, com domínio próprio de cada empresa. Um SQLite por ambiente pode atender um piloto limitado se as medições justificarem; é preciso testar concorrência, restauração, retenção e capacidade. Um servidor separado não protege contra todos os riscos se a conta SES, o código vulnerável ou a administração forem compartilhados.

**SaaS compartilhado.** Evoluir para PostgreSQL gerenciado, workers separados da API e fila distribuída. Aplicar escopo da organização no servidor e defesa adicional no banco, como políticas de acesso por linha. Separar também cache, arquivos, exportações, relatórios, logs, eventos e backups. Acrescentar quotas por cliente, distribuição justa da fila e medição de uso. Testar acessos cruzados e vazamentos antes de colocar dados reais. Um campo `tenant` no banco é apenas parte desse trabalho.

**AWS do cliente.** Preferir autorização por role com permissões mínimas e credenciais temporárias, com proteção contra associação à conta errada; evitar coletar chaves permanentes. Definir quem administra domínio, SES, quota, eventos, alertas e incidentes. A Posta continua responsável pela segurança do software e pelo tratamento que realizar dos contatos.

## Separação dos envios e reputação

Cada cliente precisa autenticar seu próprio domínio/remetente. O remetente `pedro@rhcursos.com.br` e a conta proprietária atuais são da operação RH Cursos. O adapter e as permissões atuais precisam evoluir para selecionar e autorizar a configuração correspondente ao cliente, sem permitir que ele use a identidade de outra empresa.

Para uma conta SES compartilhada, avaliar tenants SES, identidades e configuration sets associados, eventos correlacionados com a organização e supressões por tenant. A AWS oferece monitoramento e suspensão individual de tenants e supressões próprias; existem cobranças adicionais. Não assumir que um configuration set sozinho oferece essa proteção ou que o recurso elimina riscos e quotas da conta compartilhada. [AWS: tenants](https://docs.aws.amazon.com/ses/latest/dg/tenants.html), [AWS: supressão por tenant](https://docs.aws.amazon.com/ses/latest/dg/sending-email-suppression-list-tenant-level.html).

Definir critérios de entrada e de suspensão: origem da lista, autorização dos destinatários, bounces, reclamações, volume, conteúdo e uso indevido. Começar com limites reduzidos e crescimento acompanhado. Uma taxa alta de reclamação precisa interromper o cliente causador antes de escalar. O produto não deve prometer caixa de entrada garantida.

O Gmail exige SPF, DKIM, DMARC e descadastro em um clique para remetentes de alto volume, além de outros requisitos; o limiar se refere a mensagens para contas pessoais Gmail, não ao tamanho total da base. Adotar autenticação e descadastro como padrão desde o piloto. [Requisitos oficiais do Gmail](https://support.google.com/mail/answer/81126?hl=en).

## Controles anteriores ao piloto com dados de terceiros

1. Identidade: email verificado, recuperação de senha segura, MFA para administração, revogação de sessões, convites e papéis de proprietário, editor e aprovador. Registrar quem exportou dados, mudou configurações e autorizou envios.
2. Isolamento: testar usuário de uma organização tentando consultar ou modificar dados de outra, inclusive via IDs, exports, jobs, eventos e arquivos. Separar privilégios de suporte e registrar acesso administrativo.
3. Envio: DNS autenticado de cada cliente, produção SES aprovada, eventos assinados operacionais, supressões e descadastro conferidos ponta a ponta, limites por cliente e bloqueio de abuso. Nenhum teste de entrega sem autorização específica.
4. Operação: monitorar falhas, fila, armazenamento e custos; aplicar atualizações; testar restauração completa; definir retenção e exclusão, resposta a incidentes, recuperação e canais de suporte. Evitar anunciar SLA sem medir capacidade de cumpri-lo.
5. Comercial: contrato de serviço/licença, suporte e responsabilidades definidos; política de uso aceitável; cancelamento e exportação; cobrança com eventos assinados, estados de assinatura e limites de consumo. Preferir checkout de provedor de pagamento sem armazenar cartão na Posta.
6. Revisão: avaliação independente da superfície de ataque, autorização entre organizações e fluxo de envio. Conferir licenças de dependências e ativos, e disponibilidade do nome comercial provisório.

Cloudflare Access pode proteger administração e ambientes dedicados. Para um SaaS, ele não substitui autenticação e autorização internas. Os endpoints públicos de descadastro e eventos SES precisam funcionar sem exigir login do destinatário ou da AWS, mantendo validação dos tokens/assinaturas correspondentes.

## LGPD e localização

Mapear responsabilidades pelo uso real: em uma oferta de software para campanhas, o cliente normalmente decide o tratamento de sua base, e a Posta trata os dados sob suas instruções. A Posta também pode ser controladora de dados usados para cadastro, faturamento e finalidades próprias. Isso precisa constar nos contratos, junto de suboperadores, segurança, retenção, atendimento aos titulares e incidentes. A classificação depende da atuação efetiva. [Guia ANPD sobre agentes de tratamento](https://www.gov.br/anpd/pt-br/centrais-de-conteudo/materiais-educativos-e-publicacoes/guia-orientativo-para-definicoes-dos-agentes-de-tratamento-de-dados-pessoais-e-do-encarregado).

Registrar origem, finalidade e evidência de autorização dos contatos, além de honrar descadastro. Não tratar o simples fato de ser aluno ou cliente como autorização automática para qualquer divulgação; a base legal e o contexto de cada operação devem ser avaliados.

A hospedagem atual em Ohio exige mapear o fluxo internacional e o mecanismo aplicável segundo a LGPD e a regulamentação da ANPD. Avaliar hospedagem no Brasil se exigida pelos compradores; isso sozinho não resolve todos os fluxos envolvendo fornecedores externos. A revisão contratual e dos mecanismos de transferência deve ocorrer antes de receber bases de clientes. [Regulamento de transferência internacional da ANPD](https://www.gov.br/anpd/pt-br/assuntos/assuntos-internacionais/transferencia-internacional-de-dados).

## Posicionamento e cobrança

Hipótese de público inicial: empresas brasileiras de cursos e consultorias que divulgam turmas para bases autorizadas e precisam segmentar por interesse, preparar campanhas e conferir resultados. A proximidade com o setor RH Cursos pode ajudar a descobrir necessidades, mas ainda não comprova demanda ou vantagem competitiva.

Proposta de valor a testar: “Organize contatos por interesse e divulgue suas turmas com domínio próprio, modelos prontos e implantação assistida.” Integração com inscrição/matrícula pode gerar diferenciação futura. Usar frequência de campanhas e matrículas atribuídas por integrações verificáveis; métricas de abertura isoladas não comprovam resultado comercial.

Mailchimp trabalha com planos que incluem limites de contatos e envios. Brevo usa faixas de volume de email que também estabelecem armazenamento de contatos; portanto, evitar a simplificação de que armazenamento é sempre ilimitado. Ambos também diferenciam recursos por plano. [Mailchimp](https://mailchimp.com/pricing/marketing/), [Brevo](https://help.brevo.com/hc/en-us/articles/208589409-About-Brevo-s-pricing-plans).

Para a Posta, testar três ofertas: essencial com campanhas e segmentação; profissional com equipe, relatórios e automações depois de implementadas; dedicada/agência com infraestrutura, suporte e identidade próprios. Não incluir recursos apenas simulados como se fossem operacionais.

Recomendação de cobrança: mensalidade pela plataforma e suporte, franquia explícita de envios, armazenamento e usuários, e excedente previamente contratado. No modelo AWS própria, destacar que o provedor é pago separadamente. Para empresas com uso sazonal, avaliar créditos com regras claras. Evitar envios ilimitados e consumo excedente automático sem transparência.

O preço deve cobrir envio, infraestrutura, armazenamento e retenção, monitoramento, atendimento, meios de pagamento, tributos, aquisição de clientes, trabalho de implantação e margem. Nenhum preço final foi definido. Mensurar especialmente tempo de suporte por cliente: baixo custo SES não significa baixo custo de operação comercial.

## Experimento proposto para a futura fase comercial

Entrevistar 5–10 empresas do nicho sobre base autorizada, volume e frequência, ferramentas usadas, tempo por campanha, problemas de domínio, orçamento e necessidade de ajuda. Apresentar uma proposta concreta de piloto pago a 3–5 delas depois de definir escopo e preço com os custos medidos.

Durante o piloto, medir configuração até primeira campanha autorizada, recorrência de uso, falhas, reclamações, restauração, atendimento por cliente, margem de contribuição e renovação paga. Registrar critérios de sucesso antes de começar e rever a oferta se a utilização depender continuamente de trabalho não coberto pela mensalidade.

Após os resultados, escolher entre continuar como serviço dedicado, vender licença com AWS própria ou investir no SaaS compartilhado. Cadastro aberto, automações complexas, white label e escalabilidade ampla pertencem a decisões posteriores sustentadas por evidência.

## Limites desta avaliação

Leitura local direcionada e consulta a fontes primárias; não houve pentest, entrevista comercial, revisão jurídica contratual nem teste de entrega ou carga de vários clientes neste trabalho. O documento não autoriza publicação DNS, disparos, aumento de orçamento ou mudança da implantação de uso próprio para operação comercial.
