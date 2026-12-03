# Revisão independente do main e do escopo supervisionado

Revisão de 02/12/2026, vinculada às Stories 1.1 e 0.2.

## Resultados executados

- Main e sessão de testemunhos passaram em 26 testes Node. Foram examinadas a posse exclusiva dos descritores, a recusa de cópias do cliente, o journal usado na reabertura, drift durante observação e encerramento do canal. A execução de consentimento cobriu confirmação, revogação, perda de resposta no fechamento e perda de confirmação.
- As duas janelas de recuperação passaram. Após commit local anterior à confirmação e após confirmação com resposta perdida, a reabertura reconciliou a operação preservando um registro de auditoria, uma entrada no journal e uma única reserva. O contexto com cabeça remota incerta permite recuperação e recusa nova concessão de consentimento.
- A extração do executor passou em 41 testes existentes de `intake-async-commit-executor.test.mjs` e `async-commit-transaction-boundary.test.mjs`, incluindo revogação da visão transacional e limites das operações por fase.
- O novo `qa_operation_scope_material_test.py` passou em seis testes dentro de contêiner Linux com rede desativada. Um processo filho manteve FDs reais 3, 4, 5 e 6, examinados pelo verificador através de `/proc`. Foram recusados main aberto somente para leitura, substituição do inode, hardlink, alteração do pin e FD de escopo apontando para arquivo regular.

O teste Linux usa arquivos reais com proprietários e permissões reais. A seleção de release previamente validada é fornecida pela fixture. O teste exercita especificamente a validação do material main e dos descritores. A validação integral de seleção, identidade de peer, systemd e ciclo de commit exige o ensaio composto correspondente.

## Correções verificadas

A posse duplicada do main passou a ser recusada antes do cleanup dos descritores pertencentes ao primeiro contexto. A projeção de credenciais do systemd aceita diretório 0500 e grupo root mantendo proprietário, conteúdo e pins verificados. A validação de diretório deixou de usar a quantidade de links como identidade imutável durante criação de sidecars SQLite. Arquivos continuam exigindo link único.

Foi identificado que exigir cabeça remota confirmada no carregamento impediria recuperar commit local anterior à confirmação. O loader agora registra a necessidade de recuperação, e o executor confere a operação persistida antes de reconciliar. O teste cobre a janela anterior ao confirm e a resposta perdida após confirmação.

## Limites do parecer

O recorte revisado passou nos comandos acima. A integração Linux de supervisor, sessão FD6, main e executor ainda precisa demonstrar grant, reserva, commit, confirmação e recuperação entre processos reais. Envio SES, consumo SQS, agendamento automático e implantação AWS permanecem fora dessas provas. A Story 1.1 continua em andamento.

Arquivos em implementação concorrente devem ser revalidados quando estabilizados. Os hashes observados neste parecer foram os seguintes.

```text
44f5be7a6995cd4703844ba4136d2afa0cf47d1e032f4d794b18f8709a080064  server/intake/operational-main-coordinator-context-engine.mjs
c75fd671899347ca9e37194be969ec890d3160d07280ec4bdef3d11ef6bc73be  server/intake/operational-supervisor-scope.mjs
7248c2eea4922d5da36060b26bbdd5e72762d8e78a048efc3f23348f42d45bf6  server/intake/async-commit-executor-engine.mjs
056d406d247f67b94f37bc0dd4eaf1e9cd28d9d20a99c367b1b428ef7b66a086  tests/qa_operation_scope_material_test.py
```

Logs temporários locais usados na revisão foram `/tmp/posta-qa-resume-main-final.log` e `/tmp/posta-qa-executor-extraction.log`. O teste Linux foi executado diretamente com saída de seis aprovações e código zero.

## Diagnóstico da composição e critérios da entrada HTTP/CLI

Na retomada do ensaio de 02/12, a falha inicial no `observeHead` foi localizada no dispatcher: o ledger não havia sido provisionado pela fixture. O EOF no FD23 invalida o cliente, de modo que a recusa posterior da marca do cliente não é a causa primária. A fixture passou a usar `DurableDispatchLedger.provision` explicitamente com a identidade do dispatcher, antes do startup, e verifica a recusa de reprovisionamento. O runtime deve continuar recusando ledger ausente, sem criação automática durante um pedido.

O journal observado às 20:08 UTC já alcançava `dispatch_once` e recusava o resultado do transporte filho. A equipe de infraestrutura identificou que a fixture ainda precisava de endpoint de autoridade. Esse avanço não constitui passagem da composição. O resultado definitivo do ensaio e seus hashes devem ser registrados em evidência própria após estabilização.

A decisão de entrada da ADR-018, seção “Entrada operacional da aplicação e CLI”, foi cotejada com `server/consent-operations.mjs`, `server/session-identity.mjs` e as rotas em `server/app-core.mjs`. A implementação posterior precisa preservar estes critérios:

- Sessão válida deriva usuário e tenant no coordenador; não presumir que sessões antigas tenham o formato atual de 64 caracteres hexadecimais. O proprietário configurado deve ser válido e não pode ser usuário demo.
- O mesmo UUID com conteúdo normalizado igual retorna o resultado; conteúdo divergente conflita. Normalizar `evidence` com a mesma regra de trim existente antes do digest. Outro tenant, ator ou contato não pode consultar o UUID existente.
- `rejected` permanece resultado terminal persistido para concessões recusadas, incluindo supressão e época imutável. Não criar outra concessão ou auditoria em repetição.
- `close` anterior ao pedido deixa tombstone; `close` posterior preserva o resultado concluído. Ambos devem serializar com `submit` e participar do protocolo durável.
- A rota GET para inspecionar uma operação, prevista na ADR, ainda não existe no adaptador legado revisado. Sua implementação deve manter autorização e não interpretar ausência de linha como cancelamento de pedido atrasado.
- Os testes de entrada devem usar CLI, HTTP, FD7 autenticado, scope FD6 e confirmação reais, incluindo sessão expirada/renovada, perda de resposta, concorrência e morte dos processos. O entry temporário da fixture interna não satisfaz esse aceite.

Esta revisão documental não executou novas suites completas nem altera o parecer de prontidão: envio e agendamento reais continuam sem aceite operacional.

## Revisão do watchdog durante concessão de escopo

A composição posterior alcançou o transporte mTLS e expôs timeout do watchdog durante inspeções repetidas no grant. A alteração revisada remove a inspeção duplicada anterior ao recebimento do frame: cada pedido conserva uma inspeção completa em `_request`, e o caminho ocioso também continua inspecionado. O heartbeat inserido entre a inspeção externa concluída e o processamento do scope reconhece um checkpoint válido; não há emissor paralelo capaz de continuar renovando o watchdog durante uma inspeção bloqueada.

Foi identificada e corrigida a janela em que `stop` ou a identidade do supervisor poderiam mudar durante a inspeção. `_check` agora revalida esses valores antes de retornar a autorização. O pin completo continua verificado no início; não foi acrescentada outra leitura integral de hashes ao final.

Execução focada: `python3 -B -m unittest discover -s tests -p 'posta_supervisor*test.py'` resultou em **102 testes, 101 aprovados e um skip**, com log em `/tmp/posta-qa-watchdog-tests.log`. As contraprovas acrescentadas verificam falha na inspeção externa sem heartbeat ou processamento de scope; falha no scope após um único heartbeat válido seguida de cleanup e contenção; e parada ou troca de identidade durante inspeção sem grant. A inspeção única por pedido e a inspeção ociosa também foram verificadas.

```text
6e5eb2e4d983723adda897a7c6d07318eeab295d2ca6031c54d917d864647675  scripts/posta_supervisor_operation_scope.py
33fcbc0f9dbd23a87daa7981ab9a0efcccb908c90d535ee5c5488b3221ebcfe9  scripts/posta-supervisor-bootstrap.py
ff81ceb87cb6c9b04a5f4a818b3e42fbc8b58b46403a1dd6e8afe00ac5173115  tests/posta_supervisor_operation_scope_test.py
9f8895b260025f2e7e0dafc04c4b0ac26697376c91730495d8941712c5582451  tests/posta_supervisor_bootstrap_test.py
```

O parecer lógico é favorável ao ajuste. Estes testes rápidos não medem o custo real de hashes, systemd e `/proc`; a margem dentro de `WatchdogSec=3s` depende de medição no ensaio composto com os hashes finais. O resultado integrado permanece separado deste parecer.

Os resultados subsequentes `/tmp/posta-infra-retomada-domain11.log` e `/tmp/posta-infra-retomada-domain12.log` foram lidos independentemente. Ambos registram uma auditoria, uma época atual e cabeça main na posição 1/versão 44; a autoridade sintética registra ledger e estado `CONFIRMED`, posição 1/versão 44, cinco pedidos distribuídos em um reserve, um confirm, um observeHead e dois observe. Não há units falhadas, e a saúde permaneceu sustentada por 25 segundos. Isso demonstra o caminho interno de sucesso sob systemd e mTLS da fixture. Não há métrica individual de scan ou maior intervalo entre heartbeats nesse resultado; a folga de tempo ainda não foi quantificada. O entrypoint continua adaptado, `productionReady=false` e `authorityExternalVerified=false`. Recuperação da geração entre processos e ingresso HTTP/CLI real permanecem pendentes.
