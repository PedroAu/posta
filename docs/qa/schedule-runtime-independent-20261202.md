# QA independente — runtime de agenda em laboratório V1 fechado

Data: 2026-12-02. Revisão funcional limitada. O código produtivo retorna `activation-closed` antes da execução; a prova usa o contexto fixture V1. Nenhum banco operacional ou destinatário externo foi usado.

## Correções acompanhadas

- Progresso: a seleção anterior de apenas uma intenção repetia indefinidamente a primeira expirada/inválida ou com stage bloqueado. Dev confirmou e corrigiu para enumeração limitada de até 32 candidatas, com cursor privado due/id entre ticks e retorno após fim. Cursor controla progresso, não autorização; a leitura ainda é integralmente autenticada em V1. Contraprova com intenção expirada anterior demonstra stage/publicação da campanha válida posterior, sem jobs da expirada.
- Exclusão: `domainBusy` era adquirido depois de await resolveMode. Chamadas simultâneas podiam compartilhar a guarda inicial e uma falha de refresh liberar busy enquanto outro tick aguardava diagnóstico. Dev moveu aquisição para antes do primeiro await, com liberação única. Contraprova retém a primeira resposta FD8, recusa segundo tick e garante FD7 inspect recusado com 503 até o primeiro terminar.

As contraprovas foram executadas nos bytes já corrigidos; não houve reversão de produção para executar a versão anterior.

## Evidência

53/53 testes em Node22.23.5, container sem rede, repo somente leitura, runner serial. Log `/tmp/posta-qa-scheduler-runtime-directed.log`; Biome lint do arquivo main passou. Inclui main/runtime, staging, seis testes de leitores e três contraprovas anteriores de geração/publicação.

Três novos testes QA foram acrescentados no final de `operational-main-coordinator-context.test.mjs`: progresso após expirado; mutex durante FD8 pendente; perda da resposta end após batch. No último, o commit local e confirmação permanecem únicos (1 reserva, 1 confirmação, 1 job privado, 1 journal); reabertura/reconciliação causal não reserva nem repete o lote.

O conjunto existente repetido demonstra timer periódico stage→publish sem comando HTTP de materialização, scope com relógio e diagnóstico branded, quota insuficiente sem reserva, rejeição de clock indisponível/grant inválido, confirmação perdida e recuperação causal. Leitores cobrem invisibilidade de stage, marcador incompleto recusado, cancelamento entre lotes e pós-publicação, pause/resume, descadastro antes do claim, relatório/inbox/unsubscribe, legado aceito na migração0011 e uma chamada SMTP sintética sem duplicação.

## Limites

O timer serializa FD7 e passos automáticos, mas a prova é laboratório V1 fechado. Ainda há seleção SQL e scans O(N) de journal/aprovação/checkpoint; este runtime não cumpre a proibição de scans no caminho produtivo ADR019 e não pode ser promovido até integração V2/read-set. A enumeração limitada nova não torna essas validações integrais incrementais.

Não houve teste integrado Linux/systemd do timer com migração/seleção V3, autoridade externa real, relógio sincronizado ou SES real. Os sinais clock/provider são fixtures branded: preservam contratos de consumo, sem provar suas fontes externas. Não há aceite AC9, baseline de quatro sondas sob carga, envio ou produção. O encerramento/recuperação foi exercitado em código real de coordenação sobre transporte de fixture; não substitui contenção de processos do futuro deployment scheduler.

Hashes associados constam em `schedule-runtime-independent-20261202-hashes.json`. Mudanças posteriores, inclusive otimização da árvore primária e read-set PK, exigem nova associação de evidência.
