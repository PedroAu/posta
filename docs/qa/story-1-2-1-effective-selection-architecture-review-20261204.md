# Story 1.2.1 — revisão arquitetural da seleção efetiva

04/12/2026, @architect; candidato `a78b2c7` + `77da0b6`, worktree de revisão independente sobre `77da0b6`. [Story](../stories/1.2.1.story.md), [contrato](../architecture/ac9-unsubscribe-inspect-readset-v1-20261204.md), [relatório candidato e cinco testes alterados](story-1-2-1-effective-selection-candidate-20261204.md).

**GO arquitetural para integração local deste diff, sujeito à convergência das revisões independentes QA/data-engineer.** Não é autorização de deploy, de selecionar uma geração no host ou de usar a cópia P1 como origem válida.

| Gate | Decisão desta revisão |
| --- | --- |
| Integração local | GO: o seletor operacional passa a usar a composição autenticada já revisada; não foi encontrado bypass novo de autoridade/fence/readset. |
| AC3 | GO técnico local para o código e a prova das duas fases. Os resultados não atestam topologia/FD6/autoridade de produção. |
| AC5 | GO da revisão arquitetural e de seus testes; **aceite consolidado permanece pendente** da convergência QA/data-engineer, integração e decisão de lifecycle. Esta revisão não marca sozinha o AC como aceito. |
| AC9 da Story 1.2 | BLOCK: não houve baseline representativa/latência, nem prova dos outros readsets. Nenhum tempo de suíte é benchmark. |

## Composição e autoridade

`executeOperationalPublicTokenLookup` chama a composição privada selecionada; `runOperationalDomainRequests` continua com handler fixo, validação de operação/protocolo/sequência e serialização. O request não injeta callback. O entrypoint `scripts/posta-intake-coordinator-context.mjs` chega a esse loop; portanto **há seleção efetiva no código candidato**, não apenas um alias de fixture. A entrada de fixture continua limitada a Linux/test/slice/contexto fixture e sem Lambda; a função operacional não usa essa flag como autoridade.

O contexto real permanece registrado privadamente, exige estado utilizável, modo normal e sessão FD6 vinculada. `domainBusy` impede concorrência durante o await. A primeira transação prova head e intervalos antes do rollback; `observeHead` usa version/position/commitment observados, sem manter a transação. Após resposta, novo fence e nova transação verificam head completo (`version`, `position`, `commitment`, `snapshot`), schema/catálogo/raízes e toda a transcrição. Prova privada é consumida uma vez; request/anchor/gateway/database trocados são recusados. Há fence e head finais antes do retorno. O resultado antes dessas barreiras não atravessa FD7.

Throw do transporte e resposta UNKNOWN marcam `recoveryRequired` **antes** do fence que pode lançar com bindings/sessão revogados. Nova tentativa falha sem segunda observação. Erros internos viram 503, não `found:false`; validação sintática anterior à composição conserva o 400 existente. O resultado permitido tem somente `found:boolean`, sem token/ID/email/diagnóstico privado. Nenhuma reserva ou confirmação de escrita é emitida pelo lookup.

Source0017 exato usa full audit nas duas fases; V1 admitido conserva a mesma regra. Target0018 usa apenas a projeção autenticada para esta consulta. Outro V2 retorna 503 antes de `observeHead`; target0018 corrompido não ganha fallback integral. Aceitar corrupção física **fora** do readset com prova íntegra é mudança intencional do escopo de leitura; não equivale a autenticar o banco inteiro. Journal válido posterior com snapshot igual, versão adulterada, prova/cursor/root inválidos e drift entre fases continuam recusados.

## Cinco alterações históricas e impacto indireto

As cinco alterações listadas pelo autor são coerentes com a seleção: expectativa diferencial dos wrappers muda para readset em ambos; nome do teste QA muda; fixture HTTP passa a target0018; V1 passa a testar o seletor operacional; ingress usa target0018 para diagnóstico válido e ganha negativo V2 intermediário. Nenhuma delas remove a contraprova de fallback autorizado, revogação, protocolo ou ausência de efeitos.

`processOperationalIngressStagingClosed` também chama o lookup exportado e, portanto, muda de leitor. O ensaio independente com FD32/33, HTTP e assinatura RSA reproduziu sete casos: target0018 válido é só diagnóstico; V2 intermediário é indisponível. Ambos permanecem HTTP503, `persistenceConfirmed:false`, `ack:false`, `deletePermitted:false`, `send:false` e sem reservas novas. SNS mantém seu verificador separado.

Há um **nome residual impreciso** em `tests/operational-unsubscribe-context-candidate.test.mjs`: “candidate uses target0018 context and keeps the public executor on its historical path”. Seu oráculo compara o resultado comum, não demonstra separação entre handlers. Após este candidato a separação deixou de existir; ajustar o nome na integração, preservando o teste. Isso é manutenção de evidência, não finding de bypass.

## Contraprovas e limites de execução

- Linux principal: **42/42 PASS**, zero skips, oito arquivos efetivamente executados. Inclui FD7 operacional, HTTP, source0017/V1, head alternativo autenticado, versão/snapshot, 128+1 real, SQL NULL/multiplicidade, esquema/cursor/root, UNKNOWN, revogação e a primeira revisão dos quatro testes novos. O comando continha também `tests/operational-queue-result-readset.test.mjs`, que não existe; Node não o contou. **Não alegamos regressão queue.result executada nesta rodada.** A suíte própria QA do autor (43/43) é evidência separada e seu log foi cotejado, não incorporado a nossa contagem.
- Linux adicional: **7/7 PASS**, `architect-unsubscribe-readset-review.test.mjs` e `architect-unsubscribe-latch-review.test.mjs`, incluindo contraprovas independentes de prova/one-shot/latch.
- Quatro testes novos na revisão final: **4/4 PASS**, repetidos após reforçar o oráculo EXCLUSIVE (contagem separada dos 42/42 anteriores): contexto clonado e sessão de outro contexto recusados antes da autoridade; source0017 com corrupção não relacionada recusado antes da observação; transporte com revogação simultânea mantém latch e não vaza diagnóstico; exclusão de domínio enquanto uma conexão externa obtém `BEGIN EXCLUSIVE` durante o await, confirmando ausência de transação de leitura concorrente **na fixture journal_mode=delete**.
- A primeira tentativa do harness novo armava a injeção também durante a abertura do contexto, que consulta autoridade; foi corrigida para armar após load. O oráculo inicialmente usava BEGIN IMMEDIATE, insuficiente para excluir leitor concorrente, e uma tentativa de reforço assumiu WAL indevidamente; a fixture confirmou DELETE. O teste final exige DELETE e usa EXCLUSIVE, sem mudar journal_mode ou dados. Nenhuma dessas tentativas exigiu alterar o candidato.
- Os resultados são fixtures Linux em Node22, rede Docker desativada, dados efêmeros. Não demonstram host, processo/peer privilegiado, promoção de origem, instalação, migração, custo/latência ou envio. Suítes concorrentes impedem qualquer inferência de benchmark.

## Logs, gates e reprodução

O log final do autor `/tmp/posta-121-effective-npm.log` foi cotejado: SHA256 `3568afed0aae2d7398d89c42eef886cbd1482168d8dea833074920e520311643`, rodapé 2.340 testes / 2.202 PASS / 138 skips / zero falhas. Conferidos também o final Linux `0a9aceee4e30df82c80fc09b74181649f0ffe3af67c6647c0751c155e40522c9` e ingress `b34dacf0b54de155c668519a0d2f2af23f74d56c4e5a34abe6da8465a8f42aaa`. A correção documental `77da0b6` corresponde aos bytes finais; contagens/hash intermediários não são gate final.

Gates independentes: lint PASS (6 infos preexistentes); typecheck PASS; build PASS; npm PASS, 2.340 testes / 2.202 PASS / 138 skips / zero falhas (287,5 s). Npm começou antes da criação dos quatro novos testes; a prova deles é Linux separada, não essa contagem macOS. Logs próprios ficam em `/tmp/posta-121-effective-architect-{linux,proof-linux,new-linux,ingress,npm,lint,typecheck,build}.log`; resumo com hashes acompanha o fechamento. Nenhum código de runtime foi alterado na revisão.

Reprodução dos quatro novos, com bind read-only da worktree e do node_modules já existente, sem rede:

```sh
docker run --rm --init --network none \
  -v /private/tmp/posta-121-effective-architect-review-20261204:/workspace:ro \
  -v /Users/pedroaugusto/Documents/Pedro/Emails/node_modules:/workspace/node_modules:ro \
  -w /workspace -e NODE_ENV=test -e POSTA_TEST_SLICE=1 node:22.23.5-bookworm \
  node --test --test-timeout=60000 tests/architect-unsubscribe-effective-selection-review.test.mjs
```

## File List

- `tests/architect-unsubscribe-effective-selection-review.test.mjs` — quatro contraprovas do seletor efetivo.
- `docs/qa/story-1-2-1-effective-selection-architecture-review-20261204.md` — parecer e limites.
- `docs/qa/story-1-2-1-effective-selection-architecture-evidence-20261204.json` — hashes, rodapés e comandos/escopos.
- `docs/stories/1.2.1.story.md` — vínculo/checklist, sem promoção unilateral de status/AC.
