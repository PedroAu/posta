# Posta | Teste único para o proprietário em 14/12/2026

**Implementação local em revisão. Produção bloqueada.** O proprietário aprovou um teste interno para um único endereço após a validação operacional. O rascunho é privado e está fora da fila. Não há autorização para disparar à base.

## Correção no código

A aplicação operacional respondia com o 503 genérico porque não havia tratamento de `POST /api/campaigns/:campaign/send-test`. A [rota dedicada](../../server/operational-application.mjs) agora autentica o pedido pelo coordenador, aceita somente o e-mail e a confirmação do nome e correlaciona a resposta pelo identificador da operação. Não aceita mensagem, modo, credencial ou outro cliente informados pelo navegador.

O [coordenador](../../server/intake/operational-main-coordinator-context-engine.mjs) distingue o diagnóstico de teste da autorização para campanhas. A preparação e o encerramento do [teste do proprietário](../../server/intake/operational-owner-test.mjs) usam o diário principal e o supervisor. A preparação vincula o operador e o rascunho a uma tentativa persistente antes da chamada. O início exige revalidação de conteúdo, sessão, consentimento, supressões, saldo, identidade da instalação, exclusividade e bloqueio dos eventos que impedem o envio.

| Situação | Resultado esperado |
| --- | --- |
| Provedor confirma aceitação e o coordenador confirma a gravação | 201 e recibo vinculado ao pedido. Não comprova entrega na caixa. |
| Outra tentativa no mesmo rascunho | 409, sem nova transmissão |
| Sessão ausente ou expirada | 401 |
| Provedor de teste ausente ou não autorizado | 403 antes de transmitir |
| Destinatário divergente, suprimido ou sem consentimento | 400 |
| Perda de exclusividade ou resultado incerto | 503, preservar o registro e reconciliar antes de qualquer ação |
| Tentativa de disparar uma campanha | Permanece fechada |

## O que ainda impede produção

O [processo instalado pelo empacotador](../../scripts/posta-intake-coordinator-context.mjs) conecta o canal de diagnóstico. Ele ainda não fornece o adaptador de envio protegido nem a trava compartilhada com o processamento de descadastros e eventos. Não há credenciais de transmissão no coordenador. A [ADR-017](../architecture/decisions/ADR-017-integracao-manutencao-v2.md) exige a proteção também para o teste real. Os ensaios usam um provedor sintético e uma trava controlada. O perfil fechado deve recusar o teste.

A aplicação de teste precisa de um rascunho salvo e de usuário e contato elegíveis. O caminho completo da tela para consultar o estado, salvar o rascunho e receber descadastros permanece pendente na aplicação operacional. A [restauração isolada](posta-restauracao-isolada-20261214.md) confirma a recuperação da cópia V0 de 03h04. Para implantar ainda faltam uma fonte atual, contenção de escritas, migração e recuperação na versão de destino, tratamento durável dos eventos e validação do serviço real. Não ativar o envio por simples alteração de flags.

## Testes locais

O [teste de integração](../../tests/operational-owner-test.test.mjs) liga HTTP, canal FD7, coordenador, SQLite e diário de operações. O cliente SES sintético captura o comando e o estado anterior à chamada. São verificados o destinatário único, o vínculo da tentativa com o comando e o recibo, a recusa de repetição, o resultado incerto e os limites de autorização. Nenhuma conexão de envio real é utilizada.

## Evidências e decisão das 19h39 de Brasília

- Na repetição isolada em Linux sem rede externa, os dois testes de envio unitário e concorrência passaram. Dois pedidos simultâneos ao mesmo rascunho resultaram em uma resposta 201, uma 409, um comando SES sintético e uma tentativa persistida. O ensaio do agendador também passou ao ser repetido separadamente. A prova multiprocesso em FD7 passou.
- `npm run lint` passou com seis informes, `npm run typecheck` e `npm run build` passaram. A execução de `npm test` durante o desenvolvimento registrou 2.249 aprovações, 238 testes ignorados e zero falhas. A verificação de concorrência foi adicionada depois e rodada separadamente. A suíte Python passou com 787 aprovações e 213 ignorados após a restauração da máscara de permissões padrão do processo de teste. O teste de diretório de socket exige 0755 e falhou sob a máscara restritiva que havia sido escolhida para os logs.
- O empacotamento inicialmente rejeitou o identificador reservado `binding` no registro do adaptador. A troca do nome para `registration` resolveu a falha sem alterar a política. O pacote aceito usa apenas os cinco módulos nativos previstos. O ensaio de seleção fechada da aplicação passou.
- Na execução paralela adicional, o teste do agendador excedeu o prazo. A rodada Linux redundante foi interrompida sob carga. O primeiro teste de concorrência não obteve um corpo JSON válido. As repetições isoladas desses dois casos passaram. Os resultados de rodadas sobrepostas não devem ser somados.
- **Falha em aberto.** No [ensaio Linux com systemd](../../tests/linux/run-operational-v2-systemd-composition-fixture.py), o perfil de autenticação V4 não completou a inicialização. O supervisor excedeu o limite de 3 s durante a rodada paralela e na repetição isolada. Agrupar a consulta das unidades do ensaio em um único processo reduziu o número de chamadas de observação, sem mudar os critérios de aprovação. Mesmo assim, o registro de 19h38min41s mostrou nova expiração e a prova retornou `application listener unavailable`. O teste não chegou a validar a requisição autenticada nesse perfil. A causa da demora não está isolada. Não se pode atribuir esse efeito à EC2 nem afirmar que foi resolvido. A configuração de produção permaneceu intacta.

Para reproduzir o ponto pendente em um Mac com a imagem e os artefatos locais já disponíveis, executar na raiz da integração.

```sh
POSTA_SYSTEMD_OFFLINE=1 python3 -B tests/linux/run-operational-v2-systemd-composition-fixture.py --checkpoint-v4-auth
```

O próximo diagnóstico é medir a primeira inspeção do supervisor entre a sinalização de inicialização e a primeira resposta ao systemd. A verificação precisa cobrir o serviço iniciado e a rota autenticada sem ampliar a janela de supervisão ou ignorar a checagem de processos.
