# Story 1.1.1 — WIP: composição local de origem, testemunha e emissor

Data 2026-12-03. Base `be7af8822a2e7ddd17e0e17da24acdf05d068000`, branch `codex/witness-local-pilot-20261203`, worktree `/private/tmp/posta-witness-local-pilot-20261203`. Relatório em preparação: código sob revisão estática, testes novos e gates deste recorte ainda pendentes. Nenhum aceite final da Story ou estado operacional é declarado.

## Estado na pausa solicitada

O usuário pausou o goal e pediu registro do trabalho. Este commit é WIP, sem QA funcional do recorte 4. Nenhum teste novo foi iniciado após a pausa. Os 18 cenários preparados ainda não foram executados; lint/typecheck/build e a suíte integral próprios também permanecem pendentes. Antes da pausa foram feitos somente formatação/verificação sintática dos novos arquivos e duas execuções preliminares das 17 regressões antigas durante a refatoração, anteriores ao código final; elas não são gates deste recorte. A correção do finding estático de precondições ainda requer reexame independente.

## Composição implementada

A factory sintética em `tests/helpers/synthetic-continuity-ledger.mjs` mantém privado o objeto de capacidade do lock. Um único `arbiter.run` captura o ledger completo, reserva a tentativa, aplica o plano condicional à origem, avança o store witness existente, observa a cabeça com challenge novo, assina a auditoria e confirma o resultado. Observações de continuidade são assinadas pelo emissor dentro do mesmo lock. Não aceita plano, callback, conexão, confirmação nem assinatura de auditor fornecidos pelo chamador; aceita somente intenção administrativa assinada e seus documentos de autorização. `scope` é dado, não capability.

A cerimônia de teste provisiona arquivos distintos para ledger, origem, witness e três signatários sintéticos. O runtime abre arquivos pinados existentes e nunca cria novamente arquivos ausentes. A chave administrativa privada não é persistida nessa composição. Origem e DO usam commits separados, com CAS e validação completos; nenhuma transação SQLite atravessa o await do ponto de interleaving. O store de referência Node/SQLite do witness é reutilizado, sem alegação de execução Cloudflare ou independência dos arquivos.

A origem executa as condições do builder de reserva contra a visão original antes de aplicar qualquer item: raiz e heads condicionais, OP/MATERIAL/KEY/RECORD ausentes. O blob canônico resultante é limitado a 8 MiB antes do UPDATE. A condição CAS compara os bytes completos anteriores, e a auditoria reconstitui a história antes do commit. O witness usa o comando idempotente original e o ledger mantém o `attemptId` reservado após falha. Uma nova composição pode reconciliar a tentativa já pendente capturada sob seu novo owner; não adota uma tentativa estrangeira que apareceu depois de sua primeira captura.

O tempo de admissão é o relógio do host do laboratório dentro do lock, não o intervalo apresentado pelo chamador. Reserve/revoke novos revalidam a janela assinada imediatamente antes do commit. Confirmação e emissão revalidam tanto a vida monotônica do challenge quanto a janela assinada da observação witness antes do efeito. Isso não prova sincronização do relógio de produção. Replay histórico preserva a evidência original; não renova autorização expirada.

## Falhas e contraprovas preparadas

Dezoito cenários estão preparados, ainda sem resultado funcional deste recorte:

- Bootstrap e avanço com observação canônica assinada, challenge consumido uma vez e três heads coerentes; API fechada, sem confirmação pública nem chave administrativa persistida.
- Nove mortes SIGKILL: depois da reserva; antes da origem; antes do commit de origem; depois da origem; antes do DO; antes do commit DO; depois do DO; antes da confirmação; depois da confirmação. Nova composição deve reconciliar sem OP/comando duplicado e preservar resposta histórica.
- Restore frio isolado da origem, do witness e dos dois, conservando o ledger: emissão deve classificar UNKNOWN e impedir reserva nova. O histórico confirmado continua histórico; não é atualidade.
- Revogação espera a operação inteira, rejeita CAS antigo e depois torna a cabeça terminal; observação CURRENT_MATCH antiga não serve para mutar o terminal.
- Expiração real, intervalo de chamador falso, ausência dos stores/signatário, Lambda até com nome vazio, modo produção e callback são recusados.
- Close durante espera após origem conserva a exclusão até o fim da promessa; impede avanço do DO e permite retomada privada posterior.
- Latch de revogação após crash de origem reconcilia diretamente para terminal.
- Colisão do `operationId` de origem com novos materiais mantém origem/witness intactos e preserva PENDING fechado para tratamento explícito.

## Revisão estática e resultados

A revisão independente de arquitetura identificou ausência de avaliação das condições originais antes de `Map.set`; corrigida antes dos testes e adicionada contraprova. Uma suspeita separada de overflow da origem foi retirada pelo revisor: `canonicalContinuityBytes` já impunha o limite antes do UPDATE. O código agora torna o ponto de medição explícito, sem contabilizar essa mudança como bug funcional corrigido.

Suíte funcional nova, regressões, lint, typecheck, build e suíte integral: **pendentes**. A coordenação mantém testes pesados em série; este relatório não transforma revisão estática em PASS. QA independente funcional deste recorte permanece pendente.

## Limites e trabalho restante

A origem é um adapter sintético de arquivo; a testemunha usa o store Node/SQLite de referência, não Workerd neste recorte. Todos os arquivos e chaves sintéticas pertencem ao mesmo usuário/host. Não há prova de custódia independente, contenção contra processo arbitrário/mesmo UID, sincronização de relógio, antirollback integral, power loss, ausência de poderes cruzados, origem DynamoDB real ou leitura externa fresca. SIGKILL não equivale a falha de disco/energia. O lock é cooperativo e local; captura de inode e hashes não estabelece segurança contra administrador hostil.

Persistem a matriz completa dos ACs, sua revisão QA e a integração candidata exigida pela Story. Oito gates operacionais continuam falsos. Nada altera main, Lambda, ACK, intake, agendamento, envio, conta externa ou autorização de gastos. A Story permanece aberta até evidência e QA próprios.
