# Story 1.1.1 — correção de capacidade de snapshot e conclusão

Data 2026-12-03. Base `cf8bdc197e3ca82038e17dc0b4ba01ac4afa810d`, worktree `/private/tmp/posta-witness-local-pilot-20261203`, branch `codex/witness-local-pilot-20261203`. Finding major #3 encaminhado pela coordenação/CodeRabbit e reproduzido por QA. Correção local, sem main/push/AWS, produção ou abertura de gates. Findings #1 (terminal pendente contratual) e #2 (queue fallback) ficam fora desta alteração.

## Problema e correção

O engine validava cada registro e HEAD individualmente. Isso não assegurava que o snapshot completo resultante coubesse no codec. Além disso, confirmação acrescentava RESULT depois de criar o evento; reserva podia admitir PENDING sem capacidade de persistir o resultado futuro. A fixture do QA mostrou reserve 31.271 → 41.221 bytes sob limite de 40.000 e confirm 17.520 → 31.271 sob limite de 28.000: ambos antes retornavam PLAN, embora a captura/reconstrução posterior recusasse o snapshot.

`checkedPlan` é executado antes de expor PLAN nos três planners. Captura a projeção completa — anchor, chaves públicas, todos os registros anteriores e novos, além da nova HEAD — usando o mesmo codec e limite de 8 MiB. Qualquer falha impede a gravação e retorna `BLOCKED`, `plan=null`, com os oito gates falsos. A verificação de confirmação ocorre **depois** de incluir RESULT. O adapter continua recalculando o plano internamente sob lock; não precisa receber plano de chamador nem alteração de schema.

Quando a projeção permanece PENDING (reserva ou latch de revogação), exige ainda capacidade para concluir a tentativa original. Não usa percentual ou orçamento configurável pelo chamador. Constrói um **limite superior de bytes/contagem**, interno e nunca retornado/persistido, composto de:

- snapshot pendente inteiro;
- RESULT e EVENT da confirmação, incluindo os nomes/chaves e revisões U64 de comprimento máximo;
- sourceArtifacts completo: gênese ROOT/HEAD derivada dos pins no bootstrap; no avanço, histórico da última confirmação mais os itens exatos do builder da reserva, substituindo apenas as heads/root previstas;
- auditor com digests, checkpoint, UUID e assinatura de comprimento fixo;
- witness com pedido ligado aos pins e margem de 4.096 bytes de wire convertidos a base64url, limite já imposto pelo parser witness; intervalo usa comprimentos máximos de inteiros seguros;
- executionFence recovery com IDs de até 128 caracteres; domínio permanece o original;
- HEAD concluída com todos os materiais anteriores/reservados em uma lista. Cada material pode aparecer no máximo uma vez entre listas ativas/revogadas; uma lista contém pelo menos tantas vírgulas quanto a divisão entre duas. Cabeça CURRENT/REVOKED/RETIRED tem fase de sete caracteres; directive existente é conservada. Também recusa PENDING sem revisão disponível para a confirmação.

O template não é uma evidência assinada nem um estado que o código possa aplicar; os preenchimentos máximos são usados somente por `canonicalContinuityBytes` para medir a capacidade. A origem é derivada de históricos já autenticados e do builder; o auditor completo da origem continua recusando órfãos, duplicatas e história diferente da cadeia exata. Não há chave privada, assinatura fabricada, export de capability ou nova API de configuração.

A margem é deliberadamente conservadora e pode recusar uma reserva cuja confirmação específica menor ainda caberia. Em contrapartida, não permite que um latch admitido consuma o espaço já necessário ao RESULT. A checagem de admissão é separada da reconstrução histórica: não invalida um histórico íntegro só porque uma nova reserva semelhante seria recusada pelo limite conservador atual. Um PENDING antigo criado sem margem não é apagado, rebaseado nem liberado pela correção; se sua confirmação ultrapassa o teto, permanece fechado para tratamento posterior explícito.

## Contraprovas e gates

`tests/spool-key-continuity-capacity.test.mjs` cria uma cópia descartável dos módulos e altera **somente nessa cópia** a constante para 40.000/28.000. Não há env/argumento de runtime capaz de reduzir ou elevar o limite produtivo. As chaves/assinaturas e os snapshots de origem são gerados pelo harness existente; a reconstrução usa o mesmo engine.

- 40k: input íntegro abaixo do teto, projeção de reserve acima; agora BLOCKED e sem plano. Reservas admitidas produzem snapshots reconstruíveis e confirmação admitida. Latches admitidos preservam conclusão.
- 28k: PENDING projetado ainda caberia, mas RESULT completo não; a reserva é recusada antes de criá-lo. Um PENDING coerente preexistente permanece legível, porém sua confirmação excessiva é BLOCKED sem plano.
- 8 MiB reais: snapshot estruturalmente válido com 8.388.608 bytes é aceito pelo codec completo; acrescentar um byte é recusado. Este vetor isola a fronteira estrutural e declara que seus índices sintéticos não constituem histórico autenticado; a prova de planos/história usa os dois casos de limite reduzido.

74 regressões dirigidas PASS (três novas), zero falhas/skips. Lint, typecheck e build separados PASS. Suíte integral final: **2.259 testes, 2.165 PASS, zero falhas e 94 skips**, em 353.172,845916 ms. [Manifesto](continuity-planner-capacity-fix-20261203.json) com versões, comandos e hashes. A execução começou somente após liberação da janela coordenada da equipe de UX e foi mantida até saída terminal 0; contagens parciais não são usadas como gate. QA independente do patch permanece pendente.

## Limites

A alteração previne planos novos acima da capacidade do snapshot e reserva margem para concluir; não cria armazenamento ilimitado, compactação, migração, recuperação automática de PENDING antigo nem reabertura de gates. O teto conservador não é benchmark de CPU/RAM hostil. Todo histórico ainda precisa ser reconstruído, e o adapter permanece sintético. Persistem as pendências da Story: composição privada de origem/DO, emissor autenticado sob lock, matriz completa desses domínios e custódia independente real. Todos os gates operacionais permanecem falsos.
