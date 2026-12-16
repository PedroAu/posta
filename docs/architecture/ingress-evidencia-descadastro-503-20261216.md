# Descadastro sob disputa da trava após HTTP 503

**Proposta local de @architect · 16/12/2026 · para revisão.** No [lote P da 0.2.1](../stories/0.2.1.story.md#1612--lote-p--descadastro-após-503-sem-repetição-ac46), o pedido gravado sobreviveu ao reinício. Quando a trava já estava ocupada, restou apenas um aviso sem identificação. A próxima prova deve recuperar esse pedido mesmo que o cliente nunca volte. A [0.2](../stories/0.2.story.md) segue em rascunho. Permanecem bloqueados ACK, remoção de barreira, ativação e envio.

## Ordem proposta

1. **Vetar antes de esperar.** No primeiro sinal de ingresso, o supervisor registra um aviso durável por ocorrência, com identidade única e ordem local, sob a mesma arbitragem da primeira escrita. Se o envio já começou, preservar a tentativa para reconciliação. O receptor apenas encaminha os bytes.
2. **Capturar antes da trava global.** Para POST manual ou one-click válido, a raiz privada cifra e autentica um HMAC de busca dos bytes exatos do token e uma prova independente contra colisão. Vincular à evidência o aviso e sua ordem, modalidade, instalação, tenant, sessão, geração e compromisso do índice na chegada, versões de política e chaves. O escopo vem da sessão confiável. Não guardar token recuperável, URL, formulário ou endereço na evidência.
3. **Confirmar o vínculo ao aviso** mesmo com a trava global ocupada. Liberar a arbitragem antes de esperar pela trava. Falha ou commit incerto preserva a lacuna e exige reconciliar o mesmo registro. Manter 503 e, no fluxo manual, aviso de falha e opção de repetir. Não programar nova tentativa.
4. **Reabrir sob contenção e trava global.** Conferir autenticidade e continuidade da sequência. Resolver cada evidência contra a geração congelada da chegada, exigindo correspondência única das duas provas. Extrair o `deliveryId` e a referência V2 originais, sem recalcular o consentimento pela inscrição atual.
5. **Conciliar sob a trava por identidade.** Reconciliar a operação incerta pelo journal e pela autoridade, sem repeti-la. Se ainda não houve admissão, gravar uma única intenção no spool com a barreira. Vincular aviso, operação, intenção, identidade de entrega e digest da carga. Retomar a intenção existente se escopo, bytes e estado conferirem. Divergência preserva o original e registra conflito. Só a admissão comprovada integra a sequência aceita do spool. Conforme a [ADR-021](decisions/ADR-021-corte-autenticado-ingresso-replay.md), confirmar efeito e marcador no mesmo commit MAIN antes de marcar a intenção aplicada. O veto permanece.

## Dependências para a próxima prova

O [índice em memória](../../server/intake/token-reference-snapshot.mjs) exige o token original em `resolve(token)`. O HMAC é irreversível e a [identidade de entrega](../../server/intake/unsubscribe-delivery-id.mjs) depende também das épocas de consentimento. Falta uma geração histórica protegida, autenticada e reabrível por evidência, com entrega e referência calculadas sob exclusão. Sem ela, manter o veto.

@data-engineer, @architect e segurança devem revisar prova contra colisão, vínculo da geração, custódia, reserva de nonce independente da trava global e formato versionado com vetores. O domínio de busca em memória difere do [contrato de dados](maintenance-spool-data-contract.md). @po delimita a fatia local e @qa verifica os casos abaixo. Infraestrutura e cotas continuam em aberto.

| Ensaio sintético | Resultado exigido |
| --- | --- |
| Trava ocupada, um POST, 503 completo, SIGKILL e reabertura sem cliente | Recuperar pela evidência, conferir uma intenção, um efeito e um marcador. Segunda varredura sem repetição. |
| Dois avisos, repetição do mesmo pedido e queda entre os commits | Preservar cada ocorrência e a ordem. Reconciliar a operação exata sem duplicar o efeito. |
| Colisão injetada, troca de tenant, nova inscrição, restauração antiga ou carga adulterada | Nenhuma escolha arbitrária ou aplicação à nova inscrição. Conservar evidência, conflito ou lacuna e veto. |
| Queda entre aviso e captura, chave ausente, disco cheio, falha de sincronização ou perda de resposta | Bloquear na dúvida. Sem prova do aviso, exigir contenção independente e recusar retomada. Nunca inferir sucesso pela ausência de pedidos. |

**Capacidade e privacidade.** Estender a [medição com 15 mil contatos sintéticos](../../scripts/benchmark-token-index.mjs) a rajadas sob disputa, duplicatas e recuperação. Medir latência da captura, espera da trava, memória, varredura, bytes por ocorrência, índices, journal, WAL e espaço mínimo. Validar limites por linhas e bytes dentro da serialização do escritor. Esgotamento mantém o veto, sem descarte ou sucesso parcial. Conforme a [decisão de Pedro](../stories/0.2.story.md#1612--decisões-de-pedro-e-verificação-local-de-recebimento), limitar o acesso a Pedro e aos serviços autorizados, cifrar com chaves separadas, revisar em 30 dias e não excluir automaticamente. Proteger também índice, cópias e chaves de leitura. Verificar ausência de dados pessoais, tokens e identificadores de busca em logs, métricas e erros.
