# QA independente — controles de fila 0017 — 2026-12-03

## Resultado

**7/7 testes próprios Node22.23.5/Linux PASS**, zero skips/falhas, 2,16s. Biome dos três arquivos PASS. Dois defeitos P2 encontrados foram corrigidos pelo desenvolvimento e as contraprovas passaram. Não há defeito confirmado pendente neste recorte. O manifesto adjacente registra fontes e evidências após as correções; não é aprovação de release produtiva ou do AC9.

## Defeitos corrigidos

1. **UUID do cliente preso após troca de ator:** a aplicação recusava corretamente com404 uma intenção pertencente ao proprietário anterior. Entretanto, o cliente conservava o UUID por caminho e o reutilizava indefinidamente, impedindo uma nova intenção manual do ator atual. Reproduzido contra api.ts/queue-operation.ts reais, com resposta HTTP sintética. Agora404 de fila encerra a intenção local; a próxima tentativa manual gera UUID novo. Não há retry automático e o tratamento de autenticação continua separado. Evidência anterior: `/tmp/posta-qa-queue-client-terminal-before.log`.
2. **Conclusão tardia recriava pendência depois da limpeza:** sequência claim → cancel → cleanup_done1 ignorando job processing → último fence recusa → finish(not_started) recolocava o job em queued. O marker ainda bloqueava envio, mas a limpeza já não voltaria a buscar essa linha; em SES, isso também conservaria quota pendente. Contraprova usou o fluxo real maintenance V2 com transporte/fence sintéticos, sem chamada de provedor. A conclusão agora consulta estado efetivo na mesma transação: campanha cancelada conserva job cancelled; pausa conserva queued para retomada. O caminho legado de erro antes do provedor também recebeu CASE atômico, revisto em código. Evidência anterior: `/tmp/posta-qa-queue-late-before.log`.

O desenvolvimento também corrigiu a compatibilidade de resume local como simulação e a persistência de id/created já existentes no JSON legado. QA verificou diretamente a reconstrução com essas chaves no início do objeto e conferiu a evidência separada HTTP/FD7 de resume local.

## Testes próprios e contrato observado

- **PK nula e limpeza:**259 jobs físicos com idNULL, sendo256 queued, um processing, um failed e um accepted. Cancelamento projeta256 cancelados imediatamente; rollback do cleanup restaura tudo. Dois lotes128, mais fechamento vazio, preservam todos os registros e finalizam cleanup_count256. Quota conservadora desce257→129→1, mantendo apenas o processing. Contadores e relatório concordam; resultado original de cancelamento permanece imutável após limpeza.
- **Concorrência e ABA:** dois planos na mesma versão não podem ambos aplicar após a primeira alteração. Retorno ao mesmo status por dois updates ainda invalida o plano antigo. UUID repetido com payload diferente retorna409 sem gravar outro resultado; retry exato conserva o resultado original.
- **Paginação e autorização:** chunks de2048 bytes reconstruíram Unicode multibyte, null e campos ausentes com digest idêntico e frames menores que4KiB. Expiração bloqueia a página seguinte; nova sessão do mesmo ator pode continuar. Outro ator com o email de owner não recebe o resultado antigo (404). Alteração editorial entre páginas retorna409. Campos operacionais posteriores não substituem o resultado histórico.
- **Formato legado:** id/created preexistentes, inclusive ordem das chaves no JSON, continuam reconstituíveis em todas as páginas, sem divergência de digest.
- **Cliente404:** duas tentativas manuais após404 usam UUIDs distintos; nenhuma chamada automática adicional ocorre.
- **Conclusão após claim:** tanto cancelamento com limpeza já concluída quanto pausa impedem markStarted; finish(not_started) conserva respectivamente cancelled/queued. Zero chamadas ao provedor.

O domínio deriva tenant/ator da sessão em cada pedido; resultado e operação conferem também campanha/ator/tenant. O executor serializa decisões privadas, reautoriza dentro da escrita e verifica versão/head/fence. Resume real mantém aprovação, provedor e relógio em scope timed; simulação local usa operação comum e não ganha gate de provedor real. Cleanup autônomo só deriva uma operação de cancelamento durável do tenant pinado; não recebe ator/SQL do caller.

A aplicação monta o retorno legado por páginas reautorizadas, conferindo offset, tamanho, base64 canônico e digest final. O marker é observado por claim e pelo último fence; processing/accepted/uncertain não são convertidos em novos envios pela limpeza. A nova conclusão tardia impede que not_started reintroduza trabalho depois de cleanup concluído.

## Execuções e limites

Comando: `docker run --rm --network none --pids-limit 32 -v /Users/pedroaugusto/Documents/Pedro/Emails:/workspace:ro -w /workspace node:22.23.5-bookworm node --test --test-concurrency=1 tests/qa-queue-controls-0017.test.mjs tests/qa-queue-client-terminal.test.mjs tests/qa-queue-late-completion-0017.test.mjs`.

Log final `/tmp/posta-qa-queue0017-final.log`:7/7 PASS. Testes iniciais reproduziram os dois defeitos antes da correção; os logs foram preservados. Nenhuma produção foi editada por QA e nenhum processo QA permanece ativo.

Conferidos separadamente logs do desenvolvimento: `/tmp/posta-queue-controls-final.log`7/7, `/tmp/posta-queue-controls-local-http.log`1/1 e `/tmp/posta-queue-controls-migration-fence.log`82/82. Não se somam essas execuções como uma suíte uniforme; algumas antecedem a última correção de finish. A prova específica do novo finish é a rodada própria final. O ramo legado app-core de retorno antes do provedor foi revisto em código, não declarado como cenário funcional independente desta rodada. Desenvolvimento coordena seus gates após a correção.

Cada página ainda executa auditoria integral e reconstrói o payload; não se infere custo constante, throughput ou atendimento ao AC9. HTTP/FD7 e recovery são ensaios locais; não provam IAM, ambiente produtivo ou entrega de mensagens. Nenhum benchmark ou suíte geral foi iniciado por QA. Nenhuma ação de QA anteriormente bloqueada automaticamente foi repetida ou contornada. Stories e gates produtivos continuam abertos.

## File List

- `tests/qa-queue-controls-0017.test.mjs`
- `tests/qa-queue-client-terminal.test.mjs`
- `tests/qa-queue-late-completion-0017.test.mjs`
- `docs/qa/queue-controls-0017-independent-20261203.md`
- `docs/qa/queue-controls-0017-independent-20261203-hashes.json`
