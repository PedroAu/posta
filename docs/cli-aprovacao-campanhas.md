# CLI de aprovação de campanhas

A CLI local usa a API autenticada. O servidor identifica o proprietário e a empresa pela sessão. Nenhum desses comandos cria uma fila ou envia email. A integração de produção permanece fechada.

Execute `node scripts/campaign-approval-cli.mjs review ORIGEM CAMPANHA` e forneça pela entrada padrão um objeto JSON com `email`, `password`, `purpose`, `windowStart` e `windowEnd`. Para `inspect` ou `approve`, acrescente o ID da revisão e forneça `email` e `password` via entrada padrão. Não informe senha em argumentos, variáveis de ambiente, logs ou arquivos. Em terminal compartilhado, use um leitor de entrada sem eco; a CLI não fornece prompt interativo seguro.

Também é possível informar uma `session` existente no JSON de entrada, cujo ciclo permanece de responsabilidade do operador. Com email e senha, a CLI cria uma sessão temporária, usa-a apenas em memória e solicita sua revogação depois da operação, inclusive em caso de erro. Uma falha de rede ou interrupção do processo pode impedir a revogação; nesse caso a sessão do servidor permanece sujeita ao prazo configurado pelo servidor. A CLI retorna erro quando a revogação falha.

A origem deve usar HTTPS ou HTTP em loopback. Redirecionamentos são recusados. Nunca imprima a entrada JSON nem armazene credenciais para fins de auditoria.

## Como conferir uma campanha local

Substitua os nomes em maiúsculas pelos identificadores da campanha e da revisão. Cada execução recebe um único objeto JSON pela entrada padrão. O servidor devolve o horário em UTC.

| Comando após `node scripts/campaign-approval-cli.mjs` | Operação no app-core | O que conferir no JSON de saída |
| --- | --- | --- |
| `review ORIGEM CAMPANHA` | `POST /api/campaigns/CAMPANHA/revisions` com finalidade e janela | HTTP 201, `id`, data de criação, hashes de versão e audiência, finalidade, janela, verificações e contagens |
| `inspect ORIGEM CAMPANHA REVISAO` | `GET /api/campaigns/CAMPANHA/revisions/REVISAO` | HTTP 200, conteúdo, remetente, rodapé, hashes, contagens, `current`, `windowState`, aprovação e eventual data e motivo da invalidação |
| `approve ORIGEM CAMPANHA REVISAO` | `POST /api/campaigns/CAMPANHA/revisions/REVISAO/approve` com `{}` | HTTP 200, identificador da aprovação, revisão, ator, instante de aprovação e `idempotent` |

Informe uma finalidade de até 1.000 caracteres e horários com `Z` ou offset numérico. O começo da janela é inclusivo e o fim é exclusivo. Antes de aprovar, inspecione a revisão retornada e confira o público e o conteúdo. Uma nova revisão invalida o vínculo anterior e preserva o histórico. Se a conexão cair na escrita local, confira o estado antes de criar outra revisão.

A inspeção omite a lista nominal. Para conferir um grupo na API local autenticada, use `GET /api/campaigns/CAMPANHA/revisions/REVISAO/audience?group=eligible&offset=0&limit=50`. Os grupos aceitos são `requested`, `eligible` e `excluded`. Mantenha o conteúdo e os dados dos destinatários fora dos logs.

## Ensaios isolados pelo canal FD7

Para comparar duas versões, guarde o ID da primeira revisão. Depois de criar a segunda, consulte a primeira com `inspect ORIGEM CAMPANHA REVISAO_ANTERIOR`. A resposta traz `current: false`, a data em `invalidatedAt` e o motivo `new_revision` em `invalidationReason`. A aprovação anterior conserva o ID, o autor e a data original. Os campos `approval.invalidated_at` e `approval.invalidation_reason` indicam quando e por que ela perdeu a validade.

No [ensaio V4](qa/story-1-1-local-acceptance-20261214.md), a consulta histórica exige a sessão do proprietário e uma revisão confirmada nessa execução. Tentar aprovar a versão anterior com o UUID reservado para a nova retorna 409. Confira o ID e examine a versão atual antes de decidir.

Somente na aplicação de teste Linux preparada para recibos, acrescente `--operation UUID` ao fim de `review` ou `approve`. Escolha um UUID v4 em letras minúsculas por decisão e guarde-o antes do pedido. O destino passa a ser `POST /api/campaigns/CAMPANHA/revision-operations/UUID`. A CLI envia `action` junto à janela e à finalidade ou ao identificador da revisão. A consulta `inspect` mantém a rota de leitura. A aplicação operacional selecionada continua com essas rotas fechadas.

A CLI só confirma a escrita ou uma recusa de domínio 404/409 se o servidor devolver o mesmo UUID no cabeçalho `X-Posta-Operation-Id` e um corpo compatível. Ela rejeita chaves JSON repetidas e respostas acima de 16 KiB na escrita ou 6 MiB na inspeção. A falha termina com código 1 e sem imprimir a resposta recebida.

- Em caso de resultado incerto, inclusive perda de resposta ou HTTP 503, repita apenas o mesmo pedido com o mesmo UUID e sessão válida do mesmo proprietário. A CLI não tenta novamente sozinha. Se o canal permanecer fechado, aguarde reconciliação.
- `request_conflict` indica que o UUID já está associado a outro pedido. Confira o pedido original. `recovered_cancellation` indica cancelamento confirmado na recuperação. Uma nova decisão exige outro UUID.
- Se a API recusar a entrada, a sessão ou a permissão antes de registrar a operação, confira os argumentos e o acesso. Uma revisão ausente ou de outra empresa pode retornar 404. Uma revisão obsoleta ou expirada exige nova revisão.
