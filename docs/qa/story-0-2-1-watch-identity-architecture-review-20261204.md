# Story 0.2.1 — re-review arquitetural de watch identity

04/12/2026, @architect. Candidato revisado: `270e99a17de9b91b3da040505e532294700401d3`, base `26c2c14`. [Story](../stories/0.2.1.story.md), [finding I1 anterior](story-0-2-1-v5-inventory-architecture-review-20261204.md) e [relatório do autor](story-0-2-1-v5-watch-identity-candidate-20261204.md). Contrato de normalização confrontado em `6c18b4c:docs/architecture/spool-v5-epoll-sdev-normalization-candidate-20261204.md`; esse documento é de commit paralelo, não ancestral de `270e99a`, e deve acompanhar o handoff da integração.

**GO para integrar apenas o helper puro não selecionado. BLOCK para coletor/verificador/release V5, AC1–6 e qualquer efeito operacional.** I1 fica resolvido no nível da representação e comparação de watch de socket com identidade distinta, desde que o chamador forneça os metadados autênticos de cada linha fdinfo. Isso não demonstra que exista tal chamador produtivo, nem prova todos os tipos de FD.

## Resultado da leitura

O observado exige exatamente `epollWatchTargets`, lista ordenada por FD e sem repetição, cada registro com exatamente `fd`, `device`, `inode` inteiros não negativos e sem bool. O schema antigo `epollWatchFds`, mistura dos schemas, campos ausentes e extras falham; não há preenchimento por consulta ao FD atual. As regras esperadas continuam usando `epollWatchRoles`.

Após associar os slots fixos e fazer a bijeção das identidades dinâmicas, o algoritmo exige alvo presente, diferente do próprio epoll, igualdade do par `(device,inode)` com o papel desse número e igualdade integral dos papéis observados/esperados. A identidade correta de outro papel não autoriza o watch. A mesma inode em outro device não coincide. Extras, socket aliases e ambiguidade de papéis dinâmicos continuam recusados; não houve relaxamento para subset.

O domínio de `device` é coerente com `6c18b4c`: inteiro **já normalizado** para `st_dev` da plataforma de captura. O helper compara inteiros; não tenta converter `sdev`, não faz fallback entre codificações nem aprende um formato que coincida. A contraprova independente usa `0x100000` nativo para major 0/minor 256 e recusa o bruto interno `0x100`. Este helper não pode determinar se o inteiro foi coletado honestamente ou se cabe na ABI futura: esse requisito permanece no parser/captura autenticada com perfil revisado. Os parsers flexíveis dos testes Linux são fixtures, não implementação do parser fechado definido no contrato.

A busca por `compare_exact_inventory`/import do módulo em `scripts`, `server` e `infra` encontra somente a definição. O diff candidato altera o comparador, testes e documentos; não conecta supervisor, launcher, FD6, policy, release ou código de envio. O diagnóstico antigo continua em outro schema e não é implicitamente adaptado.

## Oráculos reproduzidos e limite adicional L1

**19/19 testes Python dirigidos PASS no Linux**, zero skips: 8 do helper, 7 arquiteturais do candidato e 4 independentes desta revisão. [Log versionado](story-0-2-1-watch-identity-architect-linux-20261204.log).

- I1 real: socket antigo permanece aberto por dup; o número é reutilizado por socket novo. A linha epoll mantém identidade antiga, a comparação recusa a nova associação e o evento continua vindo do socket antigo. Caso estável real continua passando.
- Independentes: mesmo inode/device diferente e inteiro de codificação bruta são recusados; identidade de outro papel não passa; schemas antigo/misto/parcial e bool/float/string/negativo/null em cada campo falham. Entrada válida não é modificada.
- **L1, limite já previsto por `anon_inode`/OFD:** dois eventfds Linux distintos têm o mesmo device/inode genérico neste ambiente. Registrar o primeiro no epoll, conservar dup, fechar seu slot e reutilizá-lo pelo segundo produz metadados `fd/device/inode` indistinguíveis para esta comparação. O helper aceita a estrutura; escrever no eventfd antigo gera evento, enquanto ler o novo retorna EAGAIN. O teste exige essa aceitação e essa diferença de comportamento para demonstrar o limite, não para aprovar uma policy V5 com esses papéis.

L1 não é regressão nem bloqueio para integração do helper puro sob seus limites explícitos. **É bloqueio para usar seu sucesso isolado como prova de OFD ou admitir essa classe no perfil V5 sem prova adicional específica.** Não basta adicionar inode/device à allowlist e considerar o objeto autenticado. A decisão de quais classes podem compor o perfil, identidade específica quando disponível, origem/referências vivas, holders e continuidade pertence ao recorte de captura/verificador. Nenhum mecanismo novo foi implementado ou autorizado aqui.

Também permanecem fora da prova: snapshot completo/coerente, captura `sdev/ino` da mesma linha original, ABI e largura, política por fase, processo/UID/cgroup/InvocationID, TOCTOU entre observações, ABA entre capturas, monitor/receipts e cinco processos reais. Uma lista sintética coerente, inclusive de valores inventados ou arbitrariamente grandes, não é autoridade nem valida o codec; a comparação apenas estabelece relações entre os dados fornecidos.

## Comando e gates

```sh
docker run --rm --init --network none --pids-limit 64 \
  -v /private/tmp/posta-v5-watch-architect-review-20261204:/workspace:ro \
  -w /workspace node:22.23.5-bookworm python3 -B -m unittest \
  tests.spool_closed_inventory_test \
  tests.architect_spool_closed_inventory_test \
  tests.architect_spool_watch_identity_review_test -v
```

`npm run lint` PASS (6 infos preexistentes, sem fixes), `npm run typecheck` e `npm run build` PASS. `npm test` integral PASS: 2.333 testes, 2.202 PASS, 131 skips, zero falhas/cancelamentos, 250,4 s. `git diff --check` PASS. A suíte npm não executa os testes Python acima; eles foram executados separadamente. Nenhum benchmark, suíte Python integral adicional, host produtivo, AWS, SQLite real, grant, ACK, remoção ou envio foi executado nesta revisão.

## File List

- `tests/architect_spool_watch_identity_review_test.py` — quatro contraprovas independentes, sem código runtime.
- `docs/qa/story-0-2-1-watch-identity-architect-linux-20261204.log` — 19 testes focados no Linux.
- `docs/qa/story-0-2-1-watch-identity-architecture-review-20261204.md` — este parecer e limites.
- `docs/stories/0.2.1.story.md` — checklist e vínculo, sem promover status/AC.
