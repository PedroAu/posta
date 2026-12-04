# Story 1.2.1 — revisão independente da correção A1

04/12/2026, @architect. Checkpoint revisado: `445dfa2334196c939e05d7481ed3d20fd1f78ba4`, sobre `fca1395`. Referências: [Story 1.2.1](../stories/1.2.1.story.md), [contrato do readset](../architecture/ac9-unsubscribe-inspect-readset-v1-20261204.md), [relatório do autor](story-1-2-1-recovery-latch-fix-20261204.md) e finding arquitetural A1 no commit `d246f63`. Worktree isolada; nenhum byte do servidor foi alterado nesta revisão.

## Decisão

**GO para integrar o patch A1 na composição de fixture não selecionada**, sujeito à concordância independente de QA e aos gates convergidos. **A1 está corrigido nesta composição:** tanto a rejeição direta do await quanto UNKNOWN/resposta não confirmada registram `state.recoveryRequired=true` antes de qualquer fence posterior capaz de lançar. O estado de recuperação é observado diretamente pela fixture sem chamar `context.status()` nem fechar o contexto para fabricar a recusa seguinte.

**BLOCK para selecionar o fastpath ou fechar formalmente AC3/AC5 neste checkpoint.** A composição continua exclusivamente de teste; `runOperationalDomainRequests` ainda seleciona o executor integral anterior. O próximo recorte é a substituição explícita e revisada desse caminho, preservando o comportamento testado, seguida de testes da seleção efetiva/contexto/FD6/FD7 e gates desse patch. A1 não permanece pendente e não se exige repetir a arquitetura ou criar novos índices. A evidência funcional de duas fases na fixture está agora coberta, mas não deve ser apresentada como implementação selecionada. AC9 continua aberto; esta revisão não altera ingressos, geração, release, grant, ACK ou envio.

## Ordem e limites verificados

- `operational-main-coordinator-context-engine.mjs:1087–1093`: o catch envolve somente `observeHead`; rejeição marca latch e falha. Classificar a resposta em boolean `confirmed` antes do fence só pode marcar recuperação; não concede autoridade, não abre transação, não retorna resultado e não consome a prova. UNKNOWN/resposta ausente marca latch, depois o fence pode falhar mantendo o latch. No caminho confirmado, o fence continua obrigatório antes do BEGIN da segunda fase.
- Head completo, gateway/contexto originais, duas transações, comparação de transcrição e resultado, `domainBusy`, fence final e marca WeakMap de uso único não foram alterados. Em qualquer erro, finally fecha a prova ainda viva e libera somente o mutex do domínio; o latch bloqueia nova admissão.
- O cliente branded produz resultados validados e converte falha de transporte em UNKNOWN, invalidando bindings. Foi testado também o outro ramo: rejeição direta por client busy, antes do catch de transporte, mantendo o cliente válido. A candidata ainda marca o latch, e nova chamada não observa novamente a autoridade. Essa contenção não depende de invalidação incidental do cliente.
- `inspectOperationalPublicTokenLookupRecoveryLatchFixture` devolve somente boolean e consulta o WeakMap original. Recusa clone, contexto fechado, NODE_ENV diferente de test, POSTA_TEST_SLICE diferente de1 e presença de Lambda; o guarda Linux continua explícito. Não recebe setter nem devolve DB/gateway/prova/chave. A observação de latch em contexto já inválido é intencional para diagnóstico de fixture e não autentica operação.
- Uma resposta CONFIRMED com FD6 revogado no await continua retornando503 no target0018. Nesse caso não é inventada incerteza remota: o latch permanecefalse, mas nenhum resultado é usado sem sessão válida. Não houve reserva ou grant.

## Provas locais independentes

**17/17 PASS em Linux/Node22.23.5, zero skips e zero falhas**, rede desativada. São9 testes do autor,5 contraprovas do parecer anterior e3 contraprovas novas. [Log versionado](story-1-2-1-a1-architecture-linux-20261204.log).

Os14 casos anteriores reproduzidos incluem UNKNOWN e exceção de transporte com latch observado, journal autenticado avançado com snapshot igual, versão inválida com snapshot/commitment iguais, V1 admitido com auditoria antes/depois, source0017, corrupção target0018, concorrência, HTTP200/404/503, paginação real128+1 e reproof/one-shot. Os3 novos casos verificam rejeição direta enquanto cliente continua válido, CONFIRMED com FD6 revogado target0018 e limites do observador de latch.

A paginação129 do parecer anterior é histórico adversarial sintético: seu trigger de não repetição é temporariamente removido e restaurado com SQL idêntico antes da validação do gateway. Não é escrita admissível de aplicação. O journal avançado válido mantém snapshot, mas muda commitment; trocar versão mantendo commitment produz head inválido, pois versão/posição entram no HMAC. Nenhuma dessas provas equivale a benchmark ou autoridade externa.

Reprodução:

```sh
git show d246f63:tests/architect-unsubscribe-context-review.test.mjs > tests/architect-unsubscribe-context-review.test.mjs
docker run --rm --init --network none --pids-limit 64 --tmpfs /tmp:rw,nosuid,nodev \
  -e NODE_ENV=test -e POSTA_TEST_SLICE=1 \
  -v /private/tmp/posta-121-a1-architect-review-20261204:/workspace:ro \
  -v /Users/pedroaugusto/Documents/Pedro/Emails/node_modules:/workspace/node_modules:ro \
  -w /workspace node:22.23.5-bookworm node --test \
  tests/architect-unsubscribe-latch-review.test.mjs \
  tests/architect-unsubscribe-context-review.test.mjs \
  tests/operational-unsubscribe-context-candidate.test.mjs
```

A cópia temporária das5 contraprovas anteriores foi removida após a execução e não é duplicada neste commit. Em checkout que já contém esse arquivo integrado, usar seus bytes existentes após conferir equivalência com `d246f63`, sem sobrescrever trabalho concorrente. A nova suíte está em `tests/architect-unsubscribe-latch-review.test.mjs`.

Gates independentes desta worktree: `npm run lint` PASS (seis infos preexistentes, zero erros), `npm run typecheck` PASS, `npm run build` PASS, `npm test` PASS (2.315 testes:2.196 PASS,119 skips, zero falhas,248,56s) e `git diff --check` PASS. A suíte macOS pula os vetores Linux; não substitui os17 testes Linux acima. Logs locais: `/tmp/posta-121-a1-architect-{lint,typecheck,build,full}.log`. Nenhum byte de servidor foi alterado em relação a445dfa2.

## File List

- `tests/architect-unsubscribe-latch-review.test.mjs` — três contraprovas novas.
- `docs/qa/story-1-2-1-a1-architecture-review-20261204.md` — este parecer.
- `docs/qa/story-1-2-1-a1-architecture-linux-20261204.log` — execução Linux17/17.
- `docs/stories/1.2.1.story.md` — vínculo e checklist da revisão; status/ACs preservados.

Sem AWS, produção, banco real, seleção de release ou envio.
