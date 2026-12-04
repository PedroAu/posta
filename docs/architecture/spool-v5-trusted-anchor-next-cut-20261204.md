# Story 0.2.1 — limite da próxima prova de âncora V5

**Decisão @architect, 04/12/2026.** Base integrada `4571e04`. **GO apenas para uma contraprova local de âncora fixada antes da execução; BLOCK para chamar o resultado de release V5 autenticada ou launcher Posta positivo.** A Story 0.2.1 segue `InProgress`, e `candidateV5:false`/`selectionAllowed:false` permanecem.

## Lacuna observada

A [fixture de grafo de fontes](../qa/story-0-2-1-v5-source-graph-fixture-20261204.md) copia seis módulos, gera `manifest.json` e passa ao próprio verificador o SHA-256 recém-calculado. O [QA](../qa/story-0-2-1-v5-source-graph-qa-review-20261204.md) demonstrou que uma árvore substituta, com novo manifesto e nova âncora coerentes, também passa. Isso comprova consistência interna, não uma escolha confiada de bytes.

`scripts/posta_spool_closed_pair_peer.py` define `acquire_spool_closed_pair`, mas não há chamada dessa função no launcher selecionado `scripts/posta_intake_coordinator_openat.py`. `AuthenticatedStartingOwner` em `scripts/posta_spool_closed_launcher_population.py` também não tem call site selecionado. O [ensaio V2 de release selecionada](../qa/story-0-2-1-v5-starting-owner-bridge-qa-review-20261204.md) prova a recusa de `/bin/sleep`, não a aceitação de um launcher V5. Um filho que apenas importa módulos por FD não se torna esse launcher.

## Menor incremento testável

1. Fixar **antes** de criar ou verificar o diretório staged um digest esperado de manifesto em um artefato de teste independente e revisado. O verificador recebe esse valor fixo, nunca o recalcula a partir do manifesto sob teste. Exigir canonicalidade, nomes exatos, hashes de todos os membros e identidade estável de arquivo/diretório com `O_NOFOLLOW` e FDs abertos.
2. Fazer uma árvore original passar e uma substituição coerente de fonte+manifesto falhar contra a âncora original. Alterar a âncora no mesmo processo construtor para fazê-la passar invalida a contraprova. Conferir também o que o filho **realmente** executa/importa por `exe`, `argv`, FD, bytes e startTick, sem chamar esse filho de launcher Posta.
3. Separar os dois resultados no relatório: a âncora fixa comprova apenas a fixture; autenticação de release V5 e launcher V5 permanecem não provadas, com `selectionAllowed:false`. Um digest literal no código do teste é um oráculo revisável para a fixture; não é uma raiz de confiança de produção.

Para o gate posterior de release, o digest esperado deve vir de uma seleção root-owned independente do staging e ligada à cadeia de integridade capturada. O `ReleaseVerifier` V2 já mostra a disciplina de seleção → manifest content-addressed → launcher/unit/interpreter → rechecagem, mas não pode ser reutilizado sobre um subconjunto dos PIDs/FDs V5 como se a composição inteira estivesse coberta. A seleção V5 terá que incluir o launcher que realmente chama o bootstrap original, os helpers, adaptador/policy, unit e todos os artefatos executados. O positivo do launcher exige essa chamada no fluxo pinado, `acquire → offer → ack → accepted → fork/exec`, em systemd privado, antes de qualquer alegação de cinco processos. `/proc/<pid>` e `pidfd` observados em instantes distintos não excluem, por si, toda troca adversarial/ABA; o inventário e a rechecagem por fase do [primeiro gate de composição](spool-v5-first-real-composition-gate-20261204.md) continuam obrigatórios.

**Limite:** nenhuma resposta positiva `mode(runtime)`, grant/scope, ACK/2xx, `DeleteMessage`, AWS/SES ou envio decorre deste recorte. Uma fixture de âncora fixa não fecha AC1–6 nem a contenção de cinco processos.

## File List

- `docs/architecture/spool-v5-trusted-anchor-next-cut-20261204.md`
- `docs/stories/0.2.1.story.md`
