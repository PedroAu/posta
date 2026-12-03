# Tentativa autorizada de login AWS — identidade divergente, 03/12/2026

Após autorização explícita do usuário, foi executado localmente `aws login --profile default`. O CLI abriu o navegador e recebeu autenticação como `arn:aws:iam::620444453976:root`. Como o perfil existente estava vinculado a `arn:aws:iam::620444453976:user/rhcursos-deployer-login`, pediu confirmação de sobrescrita. A troca foi recusada com `n`, conforme orientação do coordenador. Não foi feito inventário com root.

O processo terminou com código 0, **o que neste caso não significa autenticação renovada**. STS foi repetido às 17:40:15–16 UTC (14:40:15–16 Brasília) para default e `rhcursos-email-deployer`: ambos retornaram 255, sessão expirada. Nenhuma identidade atual foi confirmada e SES/SNS/SQS/SSM/EC2 permanecem sem consulta atual. Não houve operação remota, comando SSM, recepção/exclusão SQS, deploy ou envio. A URL de autorização e seu challenge não foram copiados para este artefato.

Próxima tentativa: o usuário deve trocar a sessão do navegador de root para o usuário IAM `rhcursos-deployer-login`, conta `620444453976`. Depois o agente pode repetir `aws login --profile default` dentro da autorização coordenada, confirmar o ARN e a conta por STS e somente então executar o inventário de metadados já preparado. Não é necessário sobrescrever o perfil com root, criar perfil novo, alterar role ou solicitar novas permissões automaticamente. Não houve segunda tentativa neste recorte.

O [inventário somente leitura preparado](aws-access-readonly-20261203.md) permanece válido como lista de consultas, e seu resultado de acesso às 17:29 UTC continua preservado como observação anterior. O JSON adjacente registra o prompt, a resposta negativa e os dois resultados STS posteriores, sem credenciais.

## Migração 0018: mapa alinhado após esta verificação

A [decisão de duas rotas](../architecture/nota-migracao-main-v2-0018.md) foi lida: V1→MAIN V2/0018 e MAIN V2→nova geração MAIN V2/0018 são protocolos distintos. A rota aplicável depende da origem efetivamente selecionada no host, que não foi observada por causa do acesso expirado; nem um futuro inventário de metadados SSM prova o schema, head ou seleção do banco. Essa leitura do host exige etapa própria autorizada, sem inferir a origem a partir da fixture ou do histórico.

Plano0013 preservado, worker sem integração produtiva de migrationPlanBytes e publisher recusando seleção existente continuam sendo limites locais conhecidos. Novo catálogo/HMAC deve ser reconstruído na nova geração, com fonte e catálogo antigos preservados; nunca instalado sobre geração ativa nem revertido automaticamente após retirada/resultado remoto incerto. Nenhum arquivo de implementação ou material administrativo foi alterado por esta análise.
