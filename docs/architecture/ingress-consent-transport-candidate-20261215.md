# Consentimento no primeiro envio · transporte local e registro candidato

**15/12/2026 · Lote C · [0.2.1](../stories/0.2.1.story.md), AC4–6**. O ensaio fechado estende a [arbitragem por instalação](../stories/0.2.story.md) ao primeiro pacote local. O contrato a seguir é uma proposta para revisão. A 0.2 continua em Draft/NO-GO.

**Bloqueador demonstrado em Linux.** Na queda do supervisor, o remetente pode conservar uma ordem e transmitir o primeiro pacote depois de um aviso confirmado. O sucessor recusou uma segunda tentativa. Essa recusa não impede o início tardio da primeira. A combinação de uma trava de vida e um `pidfd` bloqueou o sucessor nos quatro casos de recuperação ajustada. Manter a integração fechada até provar a cobertura de todos os escritores e transmissores.

## Evidência com o supervisor vivo

O supervisor Node reutiliza a trava cooperativa por instalação e a transação do [supervisor de teste](../../tests/helpers/ingress-consent-supervisor.mjs). O remetente é outro processo, iniciado com ambiente vazio e dois sockets anônimos para controle e transporte. Ele só recebe uma ordem de parada ou um UUID sintético. Não recebe caminho, descritor do spool, segredo ou capacidade de escrita no registro.

O observador Python executa em um terceiro processo. Antes de o supervisor transmitir o UUID ao remetente, verifica que o socket de destino está vazio e que nenhuma outra escrita pode adquirir a trava SQLite. O remetente escreve no socket Unix `SOCK_SEQPACKET`. O observador exige o mesmo UUID e as credenciais `SCM_CREDENTIALS` do PID, UID e GID do remetente. Outra tentativa de escrita deve encontrar `SQLITE_BUSY`. Só então o supervisor registra `started` e conclui a transação. A observação é o recebimento do pacote pelo kernel local no destino.

Um processo concorrente reutiliza o registro de aviso e disputa a trava global. A revogação invalida a capacidade do supervisor. O observador testa a exclusão por `flock` independente durante a drenagem e após EOF e saída comprovada do remetente, antes de autorizar o retorno da seção crítica. O supervisor readquire a trava e verifica que o veto persiste sem depender do arquivo auxiliar de falha.

| Ordem | Pacotes recebidos | Registro preservado |
| --- | ---: | --- |
| Aviso confirmado após armar e antes da segunda transação | 0 | `armed`, aviso pendente |
| Primeiro pacote antes do aviso, saída cooperativa | 1 | `started`, aviso pendente |
| Primeiro pacote antes do aviso, SIGKILL do remetente durante a drenagem | 1 | `started`, aviso pendente |

A prova usa uma tentativa preparada sintética, sockets privados, processos cooperativos e observação síncrona. O ensaio da rota HTTP e do desafio privado permanece separado. A porta de controle deste teste não implementa FD34. Não houve acesso a SES, tráfego externo, mudança de versão, resposta positiva, ACK, remoção de barreira ou envio de e-mail. Seguem sem prova a contenção do host, os bytes do transporte do SDK e a reconciliação externa. O recebimento de bytes só indica que a chamada pode ter iniciado.

## Queda do supervisor com o remetente sobrevivente

O processo observador conserva a identidade física e a geração informadas pelo supervisor antes da queda. O remetente se suspende por `SIGSTOP` em um ponto determinado do ensaio. O observador confirma a suspensão com `waitid`, a ausência de pacotes adicionais e a posse da trava. Em seguida mata apenas o supervisor com `SIGKILL` e aguarda sua saída.

Um processo novo, sem canal de transporte, consegue adquirir a mesma trava com o remetente antigo ainda suspenso. A tentativa original permanece no registro, ainda sem aviso. Usando os identificadores originais, o processo recusa duas tentativas sintéticas, uma com o mesmo ID e uma com outro ID. Depois confirma o aviso e testa uma geração divergente. O registro rejeita essa geração e deixa o marcador de indisponibilidade. Não foi atestada ou ativada uma geração sucessora.

| Ponto de suspensão | Registro recuperado | Resultado da retomada por `SIGCONT` |
| --- | --- | --- |
| Ordem recebida, antes da escrita no socket | `armed` | Após o aviso, chega o primeiro pacote. O UUID e as credenciais do kernel identificam a tentativa e o processo antigos. |
| Pacote já observado, com `started` confirmado antes da queda | `started` | Nenhum pacote adicional. A trava já tinha sido readquirida antes da saída do remetente. |

O fechamento do canal de controle não revoga uma ordem que o processo já leu. O remetente deste ensaio percebe EOF depois de escrever. Uma leitura adicional antes da escrita ainda permitiria uma suspensão entre as duas operações. Ler o registro ou readquirir o `flock` também não comprova que o transporte anterior foi drenado. O teste reproduz um limite da arquitetura simulada. Não houve uso do transporte real.

## Ajuste local de recuperação com trava de vida e pidfd

O lançador abre um arquivo exclusivo para a vida do remetente e entrega um descritor somente leitura. O remetente adquire `flock` exclusivo nele antes de sinalizar prontidão. O lançador fecha sua cópia e conserva um `pidfd` aberto para o processo original, sem depender de consultar um PID reciclável. O arquivo não dá acesso ao spool. O sucessor recebe os identificadores da instalação e o `pidfd` do lançador. A recuperação exige, nesta ordem, trava global, identidade física do arquivo, posse exclusiva da trava de vida em outra abertura e indicação de saída pelo kernel no `pidfd`. Falha em qualquer etapa impede a confirmação do aviso por esse caminho. A tentativa inicial permanece como veto durável.

O observador conserva o remetente suspenso até testar a recusa. Ele então encerra o remetente por `SIGKILL`, aguarda EOF e a saída e repete a recuperação. Obtida a contenção, o sucessor ainda recusa o ID anterior e outro ID, registra o aviso e rejeita uma geração divergente. A confirmação testada consiste apenas na leitura do estado local `pending=1`. Nenhum ACK é emitido.

| Caso ajustado | Motivo da recusa antes da contenção | Resultado |
| --- | --- | --- |
| `held-before-byte` | Remetente vivo com a trava de vida | Zero pacotes. A tentativa permanece em `armed`. |
| `held-after-byte` | Remetente vivo mesmo após perder a transação do supervisor | Um pacote anterior à queda. O teste observa o journal de rollback, a disputa de escrita e a perda do UPDATE do aviso sem commit. O registro permanece em `started` com `pending=0` até a contenção. |
| `held-duplicate` | Um descritor duplicado mantém a trava após EOF e saída | A recuperação ainda falha após encerrar o remetente. Só avança depois de fechar a cópia. Zero pacotes. |
| `held-early-close` | O remetente soltou a trava cedo, mas o `pidfd` mostra que segue vivo | A aquisição da trava de vida é insuficiente. A recuperação fica bloqueada até a saída. Zero pacotes. |

**Limite da mitigação.** O lançador de teste sobrevive à queda, conhece o remetente, retém a intenção de registrar o aviso e exerce a contenção. A trava não cancela uma ordem em memória. Um remetente que retomasse antes da contenção ainda poderia transmitir antes da confirmação do aviso. Os casos ajustados provam a recusa do sucessor no caminho de recuperação ensaiado. Não há prova de que todos os escritores obedeçam à trava, de sobrevivência do registro de espera à perda do lançador, de custódia autenticada do `pidfd` ou de contenção de um processo descendente com acesso independente ao transporte. Exigir essas provas antes da integração. O uso de `SIGSTOP` apenas controla a ordem dos eventos no teste.

### Próximo ajuste a revisar

Provar em uma fixture separada que o processo responsável pela exclusão curta controla o único descritor capaz de iniciar o transporte. O remetente privado poderá preparar o trabalho sem reter um caminho autônomo de saída e sem receber acesso ao spool. Antes de uma transição de geração, exigir prova de que nenhum transmissor antigo ou descritor duplicado sobreviveu. Preservar a tentativa incerta, a possibilidade de registrar avisos e o bloqueio de novos inícios durante a contenção. A escolha do processo, a proteção das credenciais e a compatibilidade com o SDK dependem de revisão.

Repetir os dois pontos de queda com o novo desenho. Exigir zero pacotes após o aviso no primeiro caso e zero pacotes adicionais no segundo. Incluir a queda do próprio dono do transporte e uma cópia residual do descritor como negativos. O contraexemplo atual deve permanecer distinguível dos testes da solução.

## Contrato candidato do registro de pendências e tentativas

Aplicam-se a [ADR-021](decisions/ADR-021-corte-autenticado-ingresso-replay.md), o [contrato de perfil](spool-authority-profile-contract-20261204.md) e o [plano físico candidato](ingress-source-cut-physical-plan-v1-candidate-20261204.md). Nenhum esquema, orçamento ou política de retenção foi aprovado neste lote.

1. **Autenticidade e sequência.** A raiz privada valida identidade da instalação, domínio, versão, geração, boot, release e identidade física dos arquivos. Cada transição vincula posição, head anterior, tipo, operação única, fase e digest da evidência disponível. Vincular aviso à intenção ordenada assim que a origem for validada. Vincular tentativa ao mesmo ID preparado em MAIN e ao journal correspondente. Confirmar continuidade com autoridade e witness do domínio sob exclusão. Assinatura local isolada não detecta restauração. Falta de prova, divergência ou posição reaproveitada mantém a instalação bloqueada. Logs só trazem identificadores opacos e estados, sem corpo, token ou e-mail.
2. **Ingresso antes da admissão.** O supervisor registra o aviso mesmo com a trava global ocupada. O aviso só veta. O receiver não escreve no spool. O commit do aviso e o início do transporte disputam a mesma exclusão curta. Se o aviso vence, nenhum byte sai. Se o início vence, preservar a tentativa e o veto posterior até a reconciliação. Bytes em trânsito e pedidos ainda não registrados precisam de cobertura própria. A ordem demonstrada aqui começa no aviso confirmado.
3. **503 sem repetição.** A resposta permanece 503. Um cliente pode nunca repetir o descadastro. Conservar o aviso e marcar cobertura desconhecida para a origem e intervalo afetados, inclusive quando a ausência de cursor impede delimitar o intervalo. Se não houver evidência recuperável, manter o bloqueio por instalação e encaminhar para revisão de cobertura. Silêncio, fila vazia, expiração ou repetição posterior isolada não autorizam liberação. Não fabricar evento ou identidade. Exigir reconciliação com a evidência original, roteamento e cobertura das fontes aplicáveis conforme ADR-021.
4. **Tentativa e drenagem.** Antes da reserva, revalidar cobertura, supressões, barreiras e registro. Revalidar no desafio e antes do primeiro byte. Gravar `armed` antes de permitir qualquer início. Tanto `armed` quanto `started` admitem resultado incerto após queda. Na revogação, impedir novos inícios e conservar a exclusão até drenagem e contenção verificadas. Reconciliar o ID original, journal, heads e evidência do provedor sem reenvio automático. A ausência de resposta não prova ausência de transporte.
5. **Capacidade e retenção.** Fixar por versão limites de registros, bytes, duração de espera e drenagem, folga de armazenamento e retenção de identidades. Medir os custos de varredura e bloqueio na carga definida pela ADR-021. Não usar o limite de requests FD6 como capacidade do registro. Ao faltar orçamento ou chegar ao limite, suspender admissão e novos inícios, manter 503 e preservar os registros existentes. Nunca descartar uma pendência ou reciclar ID para abrir espaço. Ausência de limites validados impede selecionar o perfil.
6. **Falha dupla.** Se falhar a gravação do registro, vetar e tentar persistir a indisponibilidade por meio independente. Se o segundo recurso também falhar, revogar a geração, interromper admissão e novos inícios e tratar a cobertura como desconhecida. O arquivo auxiliar da fixture compartilha o volume e não garante independência. Reinício exige prova externa positiva de continuidade e cobertura. Sem essa prova, permanecer fechado mesmo com ambos os arquivos vazios ou restaurados.
7. **Mudança de geração.** Antes da reabertura, conter a geração antiga e seus transmissores, drenar ou preservar a incerteza, validar pins físicos e reconciliar a última operação por identidade e head sob a nova exclusão. Falta de geração, troca de inode, rollback, confirmação perdida ou processo sobrevivente impedem novos inícios. Nenhuma das transições propostas retira a barreira, emite SourceCut ou permite ACK.

## Checklist do incremento

- [x] Exercitar as duas ordens, a perda do remetente e a reabertura com veto. Em Docker Linux `node:26.14.0-bookworm`, sem rede externa, raiz e checkout somente leitura e `/tmp` descartável, `node --test tests/ingress-consent-transport.test.mjs` passou 9/9 com supervisor UID 0 e remetente UID 65534. Repetição com `--user 1001:1001 --cap-drop ALL` passou 9/9. A segunda execução usa o mesmo UID para ambos, sem demonstrar isolamento de permissões entre papéis. Biome lint dos dois arquivos JavaScript passou.
- [x] Reproduzir a perda do supervisor antes e depois do primeiro pacote. Dois dos nove casos exigem a reprodução do problema para passar. O resultado mantém o bloqueio.
- [x] Comparar os controles com a recuperação protegida por trava de vida e `pidfd`. Exercitar rollback, descritor residual e fechamento antecipado.
- [ ] @qa revisar as credenciais do pacote, as duas ordens e os pontos de falha. Demonstrar contenção de todos os transmissores e ensaiar perda do lançador, falha dupla e cobertura desconhecida antes de propor integração.
- [ ] @data-engineer e @architect definir autenticação, migração, contenção, medição, limites e custódia. @po avaliar retenção e tratamento do 503 sem repetição. A integração operacional requer decisão separada.

## File List

- `docs/architecture/ingress-consent-transport-candidate-20261215.md`
- `tests/ingress-consent-transport.test.mjs`
- `tests/helpers/ingress-consent-transport-supervisor.mjs`
- `tests/linux/run-ingress-consent-transport.py`
