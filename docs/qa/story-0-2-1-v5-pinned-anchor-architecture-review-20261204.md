# Revisão arquitetural — âncora fixa da fixture V5

**Base revisada:** `1968eae`, Story 0.2.1, comparada à decisão `d30ed13`. **Decisão: GO apenas para integração local da fixture; BLOCK para release/launcher V5, cinco processos e AC1–6.** `candidateV5:false` e `selectionAllowed:false` permanecem.

## Conferência independente

- O SHA-256 esperado `cced68a72673118c7b0c4e719b37620a770489978761b7c774af289dd5754f62` é literal no código da fixture, fora do diretório staged e definido antes da criação do manifesto. `verify_pinned_graph` usa esse valor, não o digest recém-calculado no staging. O teste de substituição altera os bytes do launcher, regenera um manifesto coerente, mostra que `verify_graph` genérico aceita a nova âncora e que `verify_pinned_graph` recusa a árvore com o pin antigo.
- Reproduzi `tests/linux/run-spool-v5-source-graph-fixture.py` no Docker `node:22.23.5-bookworm`, `--init`, `--network none`, 64 PIDs, worktree somente leitura. Exit 0: oito arquivos no manifesto, sete fontes importadas por FDs 40–46, filho pinado por FD35, `launcherSourceImported:true`, `launcherMainInvoked:false`, seleção fechada.
- Reproduzi `python3 -B -m unittest tests.spool_v5_pinned_source_fixture_test tests.qa_spool_v5_source_graph_review_test -v` no mesmo ambiente: **7/7 PASS**. O diff do commit se limita à fixture, teste, Story e relatório; `git diff --check` passou. SHA-256 da fixture `e1843df357feddffc7a383fd32502570956ae04a050d83138009fb9d1c79b1e0` e do launcher lido `893569b52e1e4f37be4ac944cc909f56aee112d1aec9c6edff73bfa1bc875f3d` conferem com o handoff.

## Alcance e próximo gate

O pin literal é independente **do staging**, mas vive no próprio código de teste. Alterar código e pin juntos ainda produz outra fixture coerente; não existe seleção root-owned V5 autenticada por uma cadeia capturada. A inclusão de `posta_intake_coordinator_openat.py` prova leitura/importação de bytes pelo filho cooperativo, não execução de `main()` ou do bootstrap. `acquire_spool_closed_pair` não tem call site no launcher, e `AuthenticatedStartingOwner` segue não selecionado. As observações `/proc`/pidfd também não constituem snapshot atômico contra ABA adversarial.

O próximo gate precisa ligar seleção/manifest/loader V5 a um digest confiado fora do construtor, executar o launcher Posta que chama `acquire → offer → ack → accepted → fork/exec` em fixture systemd privada, e provar os cinco processos, FDs por fase, handoff e probes conforme o contrato. Este commit não permite `mode(runtime)`, grants, ACK/2xx, `DeleteMessage`, AWS/SES ou envio. Os gates gerais do autor constam no handoff; esta revisão repetiu apenas os testes Linux dirigidos, que cobrem o risco novo.

## File List

- `docs/qa/story-0-2-1-v5-pinned-anchor-architecture-review-20261204.md`
- `docs/stories/0.2.1.story.md`
