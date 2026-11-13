# Implantação da Posta — 13/10/2026

> Registro da implantação de 13/10/2026. Recursos, perfis, saúde e quotas abaixo são fotografias daquela execução, não verificação atual. Consulte o [estado consolidado](estado-do-projeto.md) e os [procedimentos de recuperação](recuperacao-e-incidentes.md).

**Infraestrutura criada, aplicação publicada com HTTPS e assinatura SES/SNS confirmada na AWS Ohio.** Os recursos estão em operação e sua cobrança recorrente começou, dentro da proposta aprovada. A referência de US$ 35/mês é uma estimativa operacional antes de impostos e câmbio, não um limite automático de faturamento.

## Concluído

- Aprovação direta de implantação e instalação do cfn-guard registrada em [autorização](evidence/aws-approval-20261013.json).
- cfn-guard 3.2.1 e cfn-lint passaram nas regras aplicáveis. CloudFormation validou os dois templates e os change sets iniciais antes da execução.
- VPC `vpc-003b04d62a61f3353`, sub-rede pública `subnet-0a6889beceffe0316`, Ohio. Rota para internet e ACL padrão conferidas; cota disponível, nenhuma instância concorrente encontrada na consulta.
- Stack `posta-host`: `UPDATE_COMPLETE`; EC2 `i-088289af2e249c75e`, t4g.small, disco gp3 criptografado de 20 GiB, IP estável **3.15.92.70**. Origem limitada à Cloudflare; administração por SSM.
- Stack `posta-events`: `CREATE_COMPLETE`; configuration set `posta-marketing`, tópico criptografado `arn:aws:sns:us-east-2:620444453976:posta-ses-events`, chave KMS própria.
- Pacote de aplicação verificado por SHA-256 e instalado. O primeiro início falhou por ausência do Buildx no pacote Docker do Amazon Linux. Buildx v0.38.0 oficial foi instalado com checksum; bootstrap CloudFormation foi corrigido e aplicado. O update reiniciou a instância EBS, preservando seu ID, IP e banco.
- Banco migrado de `data/bootstrap/posta-owner.sqlite`, criado pelo proprietário: uma conta, um workspace real, nenhum contato e nenhum job. Demonstrações e workspaces de teste do banco de desenvolvimento não foram migrados.
- Aplicação saudável (HTTP 200 interno), inclusive após o reinício. Cadastro público e demonstração retornaram 403; webhook sem assinatura retornou 403. `SEND_ENABLED=false`, sem chaves estáticas AWS e sem perfil CLI dentro do container. A identidade AWS do host corresponde à role da instância.
- Timer de backup ativo. Backup real enviado ao S3 privado, baixado e conferido com integridade SQLite `ok`, proprietário presente e um único workspace.
- Cloudflare: regra **Posta — TLS estrito**, ativa somente para `http.host eq "posta.rhcursos.com.br"`. As rotas Workers existentes atendem outros hostnames e não interceptam a Posta.
- Após autorização direta do proprietário para publicar com o login da Posta, registro A `posta` → `3.15.92.70` salvo com proxy habilitado e TTL automático. DNS autoritativo e DNS-over-HTTPS confirmaram os IPs do proxy; o navegador abriu o hostname normal.
- Caddy reiniciado após a publicação para renovar a tentativa de emissão que antes encontrava NXDOMAIN. HTTPS público retornou 200 com validação de certificado e regra Strict; nenhuma proteção TLS foi reduzida. A consulta histórica a `/api/bootstrap` sem login retornou 401 (não há essa rota implementada; o middleware protege `/api` e o endpoint de estado é `/api/state`), cadastro/demo retornaram 403 e webhook sem assinatura retornou 403.
- Assinatura HTTPS SNS `arn:aws:sns:us-east-2:620444453976:posta-ses-events:cc3abf70-d466-4d4f-8324-992678b91d8c` confirmada pelo operador. O webhook recebeu e validou a confirmação assinada; o token foi processado por script local usando backup privado, sem impressão do token ou instalação de credenciais administrativas no servidor. ARN configurado no container e registro pendente removido. O diagnóstico com a role EC2 confirmou eventos conectados, sem erro, sem raw delivery ou filtro e com envio desabilitado.

## Situação após a implantação e pendências do registro

1. Login proprietário conferido no navegador público. Preencher o endereço físico real nas Configurações editáveis, antes da primeira campanha para a base (o teste técnico restrito tinha regra própria).
2. Pedido de produção SES autorizado, submetido e aprovado, com os canais informados (formulário do site e inscrição no curso) e frequência ainda não definida. Revisão AWS **GRANTED**, cota de 50.000 destinatários/24 horas e taxa de 14 por segundo. A identidade e o DKIM estão verificados. Um único teste expressamente autorizado foi aceito e entregue para `pedro@rhcursos.com.br`; campanhas para a base continuam desabilitadas.
3. Antes de usar a base, preencher o endereço físico, conferir a caixa do destinatário e validar o descadastro. O [piloto RH Cursos](piloto-rh-cursos.md) registra a sequência e os critérios; a [correção da importação e teste real](importacao-e-teste-20261013.md) contém a evidência atual.

## Acesso e evidências

O perfil CLI `default` foi restaurado para `rhcursos-deployer-login`; a aplicação local usa o alias direto `posta-local-ses`. O perfil administrativo temporário `rhcursos` foi utilizado somente no computador do operador. Nenhuma sessão root foi instalada na EC2.

[Estado da implantação](evidence/aws-deployment-current.json), [verificações na EC2](evidence/remote-check-current.json), [saúde após reinício](evidence/after-reboot-check.json), [backup real](evidence/remote-backup-check.json), [correção Buildx](evidence/buildx-source.json), [guard](evidence/aws-guard-validation.json), [template efetivamente aplicado](evidence/host-deployed-template.json), [orçamento](orcamento-aws.md).

[HTTP público do piloto](evidence/pilot-public-http-check.json), [diagnóstico SES/SNS no servidor](evidence/pilot-sns-config-check.json), [DNS publicado](evidence/piloto-dns-publicado-20261013.png), [login público](evidence/piloto-login-publico-20261013.png).

O proprietário entrou no workspace público, confirmado no navegador. Campanha técnica e segmento interno foram salvos; uma prévia foi criada na Caixa de teste, sem envio externo. Correções de status e validação de endereço postal foram publicadas após 35 testes de backend e build, com backup prévio e banco preservado. [Release do piloto](evidence/pilot-release-manifest.json), [atualização na EC2](evidence/pilot-update-result.json), [dados de negócio declarados](evidence/pilot-business-details-20261013.json).

Fonte para o comportamento de reinício com UserData/EBS: [AWS CloudFormation EC2](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-ec2-instance.html). Fonte da regra SSL específica por hostname: [Cloudflare Configuration Rules](https://developers.cloudflare.com/rules/configuration-rules/settings/).
