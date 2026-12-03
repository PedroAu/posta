# Executor principal e escopo do supervisor

02/12/2026. Stories 1.1 e 0.2, conforme ADR-018.

O entrypoint real carrega main no FD4, o pin administrativo no FD5 e a sessão do supervisor no FD6. A conexão SQLite e a chave ficam privadas no contexto. A operação de consentimento recebe um escopo original, usa seu operationId no journal, reserva a autoridade, confirma PREPARED, faz commit local e confirma o resultado remoto. O encerramento do escopo precisa responder antes do retorno de sucesso.

A extração do executor conserva o wrapper legado com dependências de migration. A composição produtiva importa o núcleo sem runner de migrations, mantendo o bundle restrito. Os emissores experimentais e as guardas de produção continuam separados.

A reabertura com cabeça remota incerta fornece apenas contexto de recuperação. Nesse estado, concessão de consentimento é recusada antes de pedir um escopo. A reconciliação valida a operação exata do journal e observa ou confirma seu resultado, sem repetir a mutação. Depois de uma recuperação bem-sucedida o contexto fecha, exigindo nova abertura e nova verificação da cabeça.

## Verificação local

- 17 testes do contexto principal passaram, incluindo posse duplicada, diretório de credenciais systemd, commit confirmado, revogação, perda de end e perda da confirmação.
- Dois cenários de reabertura cobrem commit anterior à confirmação remota e resposta perdida depois da confirmação. Ambos preservam um registro de consentimento, uma entrada do journal e uma única reserva.
- 33 testes existentes do executor passaram junto com a suíte dirigida, totalizando 50 após os dois cenários adicionais de recuperação.
- Empacotador do entrypoint real passou 19 testes.
- Suíte Node completa passou 1.714 de 1.732 testes, com 18 opt-ins pulados e zero falhas. Node 25.8.1. Log temporário em /tmp/posta-dev-operational-full.log.
- Typecheck e build passaram. Lint passou com quatro informações preexistentes e um aviso de variável sem uso no materializador Linux em edição paralela.

A falha de escrita inicial veio do pin de nlink do diretório no APFS, cujo valor muda ao criar o journal SQLite. O pin do diretório preserva device, inode, owner e modo. Arquivos continuam exigindo um único link. A marca de posse main recusa segunda conexão para o mesmo inode ou descritores antes de qualquer cleanup que afete a conexão existente.

## Pendências e alcance

Os testes JS usam banco real temporário e transportes controlados. A prova supervisor/launcher/main entre processos está em execução pela infraestrutura. O entrypoint produtivo carrega os recursos e aguarda operações. A entrada autenticada de domínio para CLI/aplicação ainda precisa ser integrada. Recuperação após morte de processos, provas no servidor AWS, ingresso durável, agendamento automático e envio permanecem pendentes.

## Autoridade mTLS do ensaio integrado

O ensaio systemd revelou que o materializador criava PKI e configuração de autoridade, mas não iniciava o endpoint HTTPS sintético. O helper `operational-v2-systemd-authority-backend.mjs` completa esse endpoint: usa mTLS, assinatura V2 e o mediador produtivo. Apenas o armazenamento Dynamo é sintético. O interpretador de condições foi extraído do ensaio de despacho/recuperação anterior e continua avaliando as condições atomicamente.

O teste local exercita `observeHead`, reserva, observação PREPARED, confirmação, observação CONFIRMED e recusa de reserva contra a cabeça antiga. O estado permanece confirmado na posição 1. O segundo teste suprime a resposta da primeira confirmação somente depois de a autoridade registrar CONFIRMED; uma nova conexão observa o resultado sem nova mutação. Os dois testes passaram. A infraestrutura integra esse helper ao processo materializador, fora da slice produtiva e dentro do contêiner sem rede externa.

A infraestrutura informou domínio11 aprovado: um registro de auditoria, epoch 1 e journal posição 1/versão 44 no main; cinco pedidos HTTPS e autoridade CONFIRMED, posição 1/versão 44. A entrada de operação ainda foi inserida em cópia temporária do entrypoint para esse ensaio, portanto não comprova ingresso FD7/HTTP/CLI. A prova de recuperação entre processos permanece em execução.

Após a extração do armazenamento sintético e integração do helper, a suíte completa executou 1.733 testes: 1.715 aprovados, 18 opt-ins pulados e zero falhas (`/tmp/posta-dev-mtls-full.log`). Lint passou com quatro informações preexistentes e typecheck passou. A opção posterior de perda de confirmação foi validada nos dois testes TLS dirigidos e lint dos arquivos alterados.

A revisão independente em `main-scope-independent-review-20261202.md` registra 26 testes main/witness, 41 testes executor/transaction e 6 testes Linux de material do escopo aprovados. O ingresso FD7 permanece fora desse alcance.

## Arquivos e hashes

- `server/intake/operational-supervisor-scope.mjs` — `c75fd671899347ca9e37194be969ec890d3160d07280ec4bdef3d11ef6bc73be`
- `server/intake/operational-main-coordinator-context-engine.mjs` — `44f5be7a6995cd4703844ba4136d2afa0cf47d1e032f4d794b18f8709a080064`
- `server/intake/operational-main-coordinator-context.mjs` — `7ccaa002d83b6b54892f86115eabb141675903229928cdfa1da4c036ab085d64`
- `server/intake/async-commit-executor.mjs` — `b9aaeb0aae89f54e40f179a6f3a6c479b0d39c48c40362c72bd690cc3f7bb6a6`
- `server/intake/async-commit-executor-engine.mjs` — `736a0360bf509fe589ead1904b9ee77504c47fc1a14a13f1d9070f0cbfda6e0a`
- `scripts/posta-intake-coordinator-context.mjs` — `bc07cb98284c3d9a2edb06ae943199959ba06fb7874d7edb147a85812af0bb99`
- `tests/operational-main-coordinator-context.test.mjs` — `b5c9a928f4921150a4dbcbb9c5934882f841a4956a343acee219dfd81cf7ec29`
- `tests/helpers/operational-v2-fixture-state.mjs` — `c50a197e50bc7ee373dd6d4d700e18740e3cf4fb863621375d51bea0f914fd1f`
- `tests/helpers/operational-v2-systemd-authority-backend.mjs` — `1409c316b224b1011b55f7515585b687d828e8ae7f2a8e2cdcea69e87e58777c`
- `tests/linux/operational-v2-dispatch-server-fixture.mjs` — `77ad6ef438a79a5bd9d6bb0657de8762bee87b920f2b72f35dc86a6e7d0549b9`
- `tests/operational-v2-systemd-authority-backend.test.mjs` — `7e1edd33b7700e1dee4f63215645af5eebc2a958356f9f0baead33ed7f889d3f`
- `tests/qa_operation_scope_material_test.py` — `056d406d247f67b94f37bc0dd4eaf1e9cd28d9d20a99c367b1b428ef7b66a086`
- `docs/qa/main-scope-independent-review-20261202.md` — `593a71696d11616f5dfa24749f115cafd1df59d772bbaf99ca8933cfbac53405`
