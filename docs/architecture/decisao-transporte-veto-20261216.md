# Veto e primeira escrita do remetente privado

16/12/2026 · Decisão técnica para o próximo ensaio Linux da [0.2.1](../stories/0.2.1.story.md). A [0.2](../stories/0.2.story.md) permanece Draft/NO-GO. Este documento não autoriza implantação, migração, grant, envio, ACK, DeleteMessage ou retirada de barreira. O POST de ingresso continua em 503.

## Fronteira escolhida

A raiz privada do coordenador mantém a exclusão global da instalação desde antes da trava de identidade e do preparo MAIN até o resultado, drenagem e contenção. O supervisor arbitra os avisos e mantém o registro autenticado da tentativa. O **remetente privado é o único processo que faz a última leitura protegida e escreve os primeiros bytes**. Conserva sozinho as credenciais e o socket de saída. O coordenador acompanha essa seção pelo canal privado vinculado à sessão e exige a prova de seu término antes de liberar a exclusão. Nenhum papel ganha escrita de spool.

A [revalidação do coordenador](../../server/intake/operational-owner-ses-coordinator.mjs) antes de transmitir o [job pelo FD34](../../server/intake/operational-owner-ses-channel.mjs) continua obrigatória. Há uma janela entre essa leitura e o [envio assíncrono atual](../../scripts/owner-ses-runtime.mjs). Uma chamada ao SDK, o consumo do desafio ou um pacote de controle não demonstram início do transporte. O protocolo atual continua recusado para esta finalidade. Preservar V4, V5 e os inventários do [perfil de teste do titular](posta-owner-test-release-profile-20261215.md). Novos quadros e descritores exigem perfil explícito e inventário nas duas fases FD6.

## Seção curta por instalação

Usar um arquivo de arbitragem dedicado e estável, sem dados, separado da trava global, do registro, do MAIN e do spool. Fixar montagem local, dispositivo e inode entre gerações. No Linux, usar travas POSIX de processo por `fcntl(F_SETLK)` no mesmo byte. Só o remetente recebe um descritor somente leitura para `F_RDLCK`. O supervisor usa `F_WRLCK` em toda decisão de aviso e na preparação da tentativa. Proibir outro remetente simultâneo, até na troca de geração. O modo de leitura só é válido com esse invariante.

Exigir um único descritor desse inode por processo, sem reabertura, duplicação ou fechamento intermediário. Fechar qualquer descritor do mesmo arquivo pode soltar as travas POSIX do processo. O supervisor verifica o conflito de escrita por `F_GETLK` com PID do remetente, pidfd, geração, sessão, processo e arquivo fixados. Uma observação isolada do PID não comprova posse contínua. A seção exige código síncrono auditável no próprio remetente e contenção física dos demais escritores.

1. **Reservar.** Sob a exclusão global, validar sessão, cobertura, aprovação, diagnóstico, veto e head. Gravar job e tentativa `prepared` em MAIN. Sob a trava curta de escrita, o supervisor revalida e persiste `armed` antes de qualquer ação possível de transporte. Vincular instalação, geração, operação original, job, tentativa, digest e head autenticado. Recusar divergência, lacuna ou registro já consumido. Encerrar cada transação antes de aguardar outro processo.
2. **Registrar aviso.** O supervisor recebe a espera sem adquirir a global. Sob a trava curta de escrita, grava e confirma o veto durável antes de soltar a trava. Um aviso entre `armed` e a primeira leitura protegida também vence. Toda entrada e todo sucessor usam o mesmo mecanismo. Não aguardar a trava bloqueando o atendimento ao remetente. Usar aquisição não bloqueante, prazo limitado e revogação no vencimento.
3. **Arbitrar no remetente.** Com o primeiro bloco pronto em memória privada, adquirir a trava curta de leitura e gerar desafio novo. Pela sessão autenticada, o coordenador ainda sob a global solicita ao supervisor a observação atual vinculada ao desafio, à tentativa e à geração. O supervisor verifica a posse do remetente e consulta o estado durável sem tentar adquirir a trava de escrita. O coordenador revalida sua posse e a sessão. O remetente verifica a resposta vinculada, ausência de veto e cobertura íntegra, ainda na mesma seção. Recusar resposta antiga, repetida, tardia, canal perdido ou qualquer interrupção da posse. Nunca guardar a resposta para uso posterior.
4. **Iniciar.** Sem liberar a trava ou delegar a uma fila, o próprio remetente executa uma única escrita não bloqueante no socket exclusivo. O primeiro retorno positivo de `sendmsg` de dados da requisição, ainda que parcial, comprova início local. Informar tentativa, desafio e resultado ao coordenador sob a trava. O coordenador acompanha a operação até o retorno ou falha, sem depender da chegada ao destino. O remetente encerra a seção após registrar o resultado no canal ou abortar e fechar a saída em falha. Sem resposta, assumir incerteza. A gravação posterior de `started` pelo supervisor preserva todo veto concorrente. Nunca aguardar essa gravação segurando a trava de leitura.
5. **Drenar.** Uma escrita iniciada permanece em voo. Impedir novos inícios, preservar avisos e acompanhar o retorno da mesma operação ou o encerramento do transporte. Na revogação, interromper a saída, conter a geração e preservar a tentativa. A trava curta não cobre a espera pelo provedor. A global permanece até o término da drenagem e comprovação da contenção.

Para um transporte futuro, exigir conexão exclusiva, sem reutilização, dados antecipados de TLS, fila de escrita autônoma, retentativa ou caminho alternativo. Só admitir preparação anterior se for comprovadamente incapaz de emitir dados da requisição. Se uma camada puder fazê-lo antes da escrita observada, o adaptador é inadmissível. Aceitação pelo kernel não demonstra aceite pelo SES, entrega ou recebimento.

## Queda, custódia e recuperação

O [corte da ponta emissora](ingress-consent-sender-cut-20261215.md) mostrou que até uma cópia enfileirada pode escrever depois da morte do dono e do recuperador. Um descritor de custódia também permite transmitir. Por isso o supervisor não recebe cópia do socket. Criar a saída dentro do remetente já isolado e provar impedimento de herança, exportação de descritores, outros sockets e operações assíncronas sobreviventes. A trava é cooperativa. Sem essa prova, recusar a entrada no perfil.

Na perda do supervisor, a trava do remetente sobrevive enquanto ele a detiver. Na perda do coordenador, a liberação automática da global não habilita sucessor. Revogar a geração, impedir nova seleção e exigir contenção dos processos e saídas anteriores antes de confirmar ordem na recuperação. Uma morte entre a última resposta e a escrita pode deixar a tentativa em voo. Nunca inferir cancelamento pelo fechamento do canal.

Se faltar trava, tempo, custódia ou prova de contenção, persistir indicação independente de indisponibilidade e veto pendente com **ordem desconhecida**. Impedir admissão e novos inícios. Mesmo um corte posterior comprovado não certifica retroativamente a ordem. Se ambos os registros falharem, exigir recuperação autenticada com evidência independente da instalação. Registro vazio, restauração local ou ausência de nova entrega após 503 não restabelecem cobertura.

Na reabertura, reconciliar primeiro a operação original por journal, head e recibos autenticados conforme [ADR-021](decisions/ADR-021-corte-autenticado-ingresso-replay.md). Qualquer `prepared`, `armed` ou `started` sem desfecho comprovado continua incerto. Divergência entre MAIN e registro conserva o bloqueio. Proibir retransmissão mesmo com outro UUID, rascunho, revisão ou geração. Registrar eventual desfecho pelo mesmo vínculo, sem apagar o veto. Permanecem com @data-engineer o formato autenticado, limites e retenção, e com @po a recuperação de cobertura quando o ingresso em 503 não se repete.

## Critério executável para o próximo lote

Criar `tests/ingress-consent-transport-interlock.test.mjs` e executar `node --test tests/ingress-consent-transport-interlock.test.mjs` em Linux sem rede externa. Usar processos reais para os três papéis e um observador Unix com `SOCK_SEQPACKET` e `SCM_CREDENTIALS`. Controlar pausas por pipes, sem inferir ordem por relógio. Cada caso usa tentativa sintética e arquivo de trava reais. O observador verifica identidade e contagem de pacotes e um concorrente independente tenta adquirir ambas as travas em cada pausa.

| Pausa ou falha induzida | Asserção obrigatória |
| --- | --- |
| Aviso confirmado após o job e antes da trava de leitura | Veto persistido com global ocupada, zero pacotes, nenhum novo início. |
| Após a última leitura e antes de `sendmsg` | Escrita da trava curta recusada por conflito com o PID esperado. Ao prosseguir, exatamente um pacote do remetente. Aviso confirmado só depois da saída da seção, ainda durante a drenagem com global ocupada. |
| Pacote retido no destino e perda da resposta antes de `started` | Um pacote pode ser lido depois do veto. Reabrir com tentativa incerta e nenhuma repetição. |
| `SIGSTOP` do remetente na seção, morte do supervisor e do recuperador, depois perda do coordenador | Sucessor não confirma ordem nem seleciona outra geração enquanto o escritor sobrevive. Prazo vencido mantém veto independente. Matar o remetente antes da escrita, provar contenção e verificar zero pacotes. |
| Cópia emissora aberta ou em trânsito, inode trocado, sessão perdida ou desafio repetido | Recusar o perfil ou revogar a geração. Reproduzir a escrita tardia com cópia fora da contenção como controle negativo. Nunca declarar ordem comprovada nesse caso. |
| Falha do aviso e do registro independente, restauração anterior à tentativa | Rejeitar reabertura e qualquer nova tentativa, inclusive com UUID diferente. |

A aprovação desse ensaio comprovaria somente a ordenação local no transporte sintético. Continuam exigidas as provas de contenção do host, sessão real, persistência autenticada, cobertura das fontes e transporte efetivo.

## Resultado do lote N em 16/12

O [ensaio de transporte](../../tests/ingress-consent-transport-interlock.test.mjs) cobre a primeira escrita dos dados de aplicação em um canal Unix local. O handshake TLS acontece antes dela. A [criação da mensagem](../../server/delivery-core.mjs) e o SDK montam um POST com um único destinatário de exemplo. O [handler de laboratório](../../tests/helpers/owner-ses-synthetic-request.mjs) confere o conteúdo e a assinatura SigV4 com uma chave sintética e interrompe a chamada. Nenhuma resposta SES é fabricada. Só o controlador de laboratório encaminha os bytes ao escritor privado.

O remetente tem três pipes distintos, a trava e o canal de controle. Ele usa um único thread, sem capacidades, com novos privilégios proibidos. O [primeiro filtro](../../tests/linux/ingress_consent_custody.py) bloqueia duplicação, herança, transferência de descritores e operações assíncronas antes de criar a saída. Durante a preparação de confiança, o limite de descritores só deixa um número disponível. O segundo filtro é aplicado depois da conexão local e antes do desafio. Nenhum dos dois permite enviar mensagens com dados auxiliares. O observador confere as credenciais do par e de cada pacote recebido.

A [sessão local](../../tests/linux/ingress_consent_tls.py) usa TLS 1.3, certificado descartável do observador e buffers em memória, sem retomada de sessão. O remetente prepara um registro de aplicação antes de pedir a observação. Na seção protegida ele escreve com `send` não bloqueante no socket conectado. Essa variante separa a escrita da capacidade de transferir descritores permitida por `sendmsg` em Unix. O teste verifica no destino os bytes originais e o identificador da tentativa.

| Condição | Evidência medida |
| --- | --- |
| Aviso anterior à resposta do supervisor | Nenhum registro de aplicação recebido. O handshake já estava completo. |
| Aviso durante a primeira escrita | A trava identifica o remetente como leitor. O aviso espera a liberação e permanece após o registro de início. |
| Resposta perdida | O destino ainda pode decifrar o pacote enfileirado. A tentativa continua bloqueada. |
| Morte dos controladores com o escritor suspenso | Veto independente, sem pacote após conter o escritor. |
| Coordenador desconectado antes da última observação | O escritor aborta e fecha a saída. |

Os doze controles de `sendmsg` anteriores continuam ativos. O controle `leaked` ainda reproduz uma escrita tardia se outra ponta tiver sido enfileirada antes da contenção. O teste adicional de encerramento distingue um pacote vazio de EOF com `SO_PASSCRED` e `recvmsg`. As duas recusas na preparação preservam o estado fechado sem armar uma tentativa.

### Fronteira que continua aberta

O [remetente atual](../../scripts/owner-ses-runtime.mjs) chama `ses.send` depois de consumir a permissão. O [coordenador](../../server/intake/operational-owner-ses-coordinator.mjs) faz a última conferência antes do FD34. Nem esse instante nem o retorno do SDK identificam o primeiro byte entregue ao kernel pelo transporte HTTP assíncrono.

Para validar um perfil instalável, vincular a requisição à tentativa persistida, à revisão aprovada, à sessão e à geração por canal autenticado. Exigir a mesma posse até o início real, tratar escrita parcial como início possível e conciliar toda perda de resposta. A prova local separa explicitamente o gerador Node do escritor Python. O Node não compartilha as restrições do processo Python. Esta prova não qualifica o adaptador TCP/TLS, o host, a autoridade externa, as credenciais de produção ou a continuidade da custódia após o último instante observado. Não altera a seleção de release, V4, V5 ou V6.
