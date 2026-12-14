# Posta — tentativa autorizada de preflight AWS pós-P1 em 14/12/2026

**Escopo autorizado pelo proprietário:** executar somente o [runner de leitura pós-P1](post-p1-aws-readonly-preflight-package-20261204.md), fixado na conta `620444453976`, sem SSM `SendCommand`, alteração AWS, P2, deploy ou envio. Os SHA-256 do runner e de seu teste coincidiam com os valores do pacote antes da execução.

## Resultado observado

**Complemento da execução.** Após a falha do runner, houve duas tentativas diagnósticas avulsas de `sts get-caller-identity`, fora do runner autorizado. Não confirmaram a identidade. A tentativa de autenticação remota do perfil de origem, coberta pela autorização prévia de login, ainda não comprovou renovação da sessão. Restringir a revalidação ao próprio runner após o login.

- `python3 scripts/post_p1_readonly_preflight.py --execute` terminou com código 1 e relatório sanitizado `complete:false`, `blockedAt:"sts.get-caller-identity"`, `reason:"query_failed"`, `steps:{}`, `executionReady:false`, `migrationSourceEligible:false` e `sendPermitted:false`. Nenhuma identidade STS foi confirmada; o runner não avançou para EC2, SSM, IAM ou S3.
- Uma repetição diagnóstica da mesma chamada STS, sem publicar stdout ou credenciais, retornou código 255 e a mensagem do AWS CLI: `Your session has expired. Please reauthenticate using 'aws login'.` O perfil `rhcursos-email-deployer` está configurado para assumir uma role a partir do perfil `default`; a sessão do navegador, sozinha, não renovou a origem da CLI.
- `aws login --profile rhcursos-email-deployer` foi recusado localmente porque o perfil contém configuração de Assume Role. `aws login --profile default` abriu o fluxo oficial no Chrome, mas a página AWS Sign-In apresentou HTTP 400 `Bad Request` antes do callback local; a execução foi interrompida. Não alteramos manualmente perfil, cookies, IAM, policy, serviço ou recurso AWS nesta tentativa. Nenhuma URL OAuth, código, token ou ARN de sessão foi preservado neste registro.

O HTTP 400 não identifica, por si, se a causa é sessão/cookie do navegador, política de login, região ou falha do serviço. Não limpar cookies nem mudar permissões como correção presumida. A próxima tentativa requer resolver o fluxo de autenticação da origem `default` e então repetir o **mesmo** runner; a primeira etapa deve confirmar conta e role antes das demais leituras. O preflight continua **incompleto**, e nenhuma versão de backup, quota atual, estado do host, fonte migrável ou prontidão de envio foi comprovada.
