# Story 1.2.1 — revisão arquitetural da seleção FD7 de fixture

04/12/2026, @architect. Código revisado: `b6629a610462d47f3e410a51c4945177dcba38ac`, base `6df6eb0`. Referências: [Story 1.2.1](../stories/1.2.1.story.md), [contrato do readset](../architecture/ac9-unsubscribe-inspect-readset-v1-20261204.md) e [relatório do candidato](story-1-2-1-fd7-fixture-selection-20261204.md). Revisão em worktree isolada, sem alterar o código do servidor.

## Decisão restrita

**GO para integração local do candidato não selecionado**, sujeito ao parecer independente QA e gates convergidos. Não foi encontrado desvio na seleção fixa do handler, serialização ou protocolo FD7. A contraprova distingue dinamicamente o wrapper candidato do operacional: somente o candidato usa o readset; o operacional continua recusando corrupção física fora do readset pela auditoria integral.

**BLOCK para declarar seleção produtiva, fechar formalmente AC3/AC5 ou aceitar AC9 a partir deste commit.** A alteração exercita o loop usado pelo coordenador, mas o entrypoint produtivo segue explicitamente ligado ao wrapper integral. É evidência adicional de composição local, não um patch de ativação. A1 permanece corrigido no código base; não se reabre esse finding. A próxima mudança deve selecionar explicitamente a implementação pretendida e provar o caminho efetivamente selecionado, com revisão/gates próprios; não criar outro wrapper de teste e chamá-lo de seleção produtiva.

## Fontes e invariantes

1. `server/intake/operational-domain-coordinator.mjs:6–35`: `runRequests` é privado. A extração preserva a fila `turn`, captura de erro na fila, concorrência entre requests e tarefas automáticas, tratamento específico de409 e fechamento do canal em finally com espera de requests/automatic/turn. Não há callback de handler vindo do request ou de uma API exportada.
2. `:38–40`: `runOperationalDomainRequests` passa sempre `executeOperationalPublicTokenLookup`, o handler integral histórico. Um quinto argumento de função, mesmo em NODE_ENV=test, é ignorado. A mudança de async para wrapper que devolve a Promise do helper não altera o contrato assíncrono do chamador.
3. `:44–47`: o wrapper candidato só passa o handler candidato depois dos guardas Linux/NODE_ENV=test/POSTA_TEST_SLICE=1/ausência de Lambda. O handler candidato, por sua vez, exige a marca original do contexto com `config.fixture`, além de toda a admissão/fence/readset vigente. Essa marca não pode ser fornecida no request.
4. `scripts/posta-intake-coordinator-context.mjs:15` e `:146–151`: o entrypoint importa/chama somente `runOperationalDomainRequests`. Nenhum arquivo de produção chama o wrapper candidato. Importar o módulo novo não seleciona o fastpath nem altera o catálogo/gateway.
5. `operational-domain-channel.mjs` não mudou: frame exato, sequence crescente, correlação por operationId, limites de entrada/saída, erros genéricos, fechamento após503 e canal privado branded permanecem. O teste HTTP do autor agora usa o wrapper candidato completo, sem montar um callback direto para o lookup.

**Limite do isolamento:** o wrapper candidato faz o guarda de ambiente antes de iniciar o loop, mas não valida `config.fixture` de forma antecipada para todos os ramos; essa validação ocorre no lookup candidato. Os demais handlers e os ticks automáticos conservam as admissões anteriores. Isso não permite usar o readset com contexto operacional, não concede nova autoridade e corresponde ao escopo declarado pelo candidato. Não alegar que esse wrapper é uma sandbox geral nem que trocar variáveis de ambiente transforma um contexto operacional em fixture. Os contextos/FD6/gateway originais continuam obrigatórios para cada operação.

## Contraprovas independentes

**15/15 PASS em Linux/Node22.23.5, sem skips ou falhas**:9 testes do candidato,2 regressões do GET público histórico e4 testes próprios. [Log versionado](story-1-2-1-fd7-architecture-linux-20261204.log).

| Caso próprio | Resultado e implicação |
| --- | --- |
| Corrupção fora do readset | Em banco sintético0018, triggers de `entities` são temporariamente removidos, a linha é alterada e o SQL dos triggers é restaurado; roots/capture permanecem anteriores. O wrapper candidato responde `{found:false}` para token ausente; o wrapper operacional retorna503 antes de observar a autoridade. Prova discriminante de seleção, não simples comparação de respostas sobre banco íntegro. A alteração não é escrita autorizada de aplicação e não sugere tolerar corrupção no caminho integral. |
| Handler fornecido pelo caller | Quinto argumento de função passado aos dois wrappers nunca é chamado. Os handlers permanecem constantes internos. |
| Tentativa de seleção no payload | Campo extra `handler` produz400; o próximo lookup sequenciado produz200/boolean. Depois de fechar o contexto original, lookup produz503 e o canal recusa novo request. Nenhuma reserva ocorre. |
| Ambiente e frame inválidos | NODE_ENV=production, POSTA_TEST_SLICE=0 e presença de Lambda, inclusive string vazia, recusam o wrapper antes de tocar canal. Sequence2 no primeiro frame fecha o canal sem escrever resposta nem despachar operação; o timer automático é encerrado sem operar. |

Os11 casos anteriores reproduzidos continuam cobrindo HTTP200/404/503, ausência de token/email nos corpos, UNKNOWN/throw e latch, FD6 revogado, fonte0017, schema target0018 divergente, corrupção entre fases e exclusão durante observeHead. Provas de SQL/NULL/multiplicidade, paginação128/129, head alternativo e one-shot permanecem nas revisões anteriores; este recorte não muda seus módulos.

O teste usa o **código real do loop e do protocolo**, com transporte `domainChannelPair` de fixture que serializa/decodifica frames e HTTP em loopback. Não usa descritor7 de uma unit systemd, peers de produção ou release selecionada. A prova negativa de sequência usa transporte de fixture explícito. Nenhuma dessas observações substitui topologia/autoridade externas nem mede AC9.

Comando independente:

```sh
docker run --rm --init --network none --pids-limit 64 --tmpfs /tmp:rw,nosuid,nodev \
  -e NODE_ENV=test -e POSTA_TEST_SLICE=1 \
  -v /private/tmp/posta-121-fd7-architect-review-20261204:/workspace:ro \
  -v /Users/pedroaugusto/Documents/Pedro/Emails/node_modules:/workspace/node_modules:ro \
  -w /workspace node:22.23.5-bookworm node --test \
  tests/architect-unsubscribe-fd7-selection-review.test.mjs \
  tests/operational-unsubscribe-context-candidate.test.mjs \
  tests/operational-public-unsubscribe-read.test.mjs
```

Gates independentes desta worktree: `npm run lint` PASS (seis infos preexistentes, zero erros), `npm run typecheck` PASS, `npm run build` PASS, `npm test` PASS (2.324 testes: 2.199 PASS, 125 skips, zero falhas, 249,28s) e `git diff --check` PASS. A suíte macOS pula os novos vetores Linux e não substitui os15 testes dirigidos acima. Logs locais: `/tmp/posta-121-fd7-architect-{lint,typecheck,build,full}.log`.

## File List

- `tests/architect-unsubscribe-fd7-selection-review.test.mjs` — quatro contraprovas novas.
- `docs/qa/story-1-2-1-fd7-architecture-review-20261204.md` — este parecer.
- `docs/qa/story-1-2-1-fd7-architecture-linux-20261204.log` — execução Linux15/15.
- `docs/stories/1.2.1.story.md` — vínculo/checklist desta revisão; status e ACs preservados.

Sem alterações em integração/main, AWS, banco real, release, ingresso, ACK, grant ou envio. O servidor b6629a6 permaneceu inalterado durante a revisão.
