# Entrada de consentimento pelo coordenador

02/12/2026. Stories 1.1 e 0.2, ADR-018 seção Entrada operacional da aplicação e CLI. Implementação local em revisão; envio e agenda não habilitados.

O anchor V2 acrescenta ownerEmail ao material coberto pelo pin administrativo FD5. O formato V1 permanece aceito para inspeção/recuperação, sem autorizar domínio. O entrypoint instalado seleciona o loop FD7 quando o anchor V2 está presente e exige canal conectado e papel systemd correto. Não há fallback de domínio se o canal faltar.

O adaptador HTTP separado implementa POST, GET e close nas URLs existentes, sem importar banco, contexto principal, autoridade ou scope. A CLI recebe sessão e conteúdo por stdin e exige UUID estável do chamador. Há validação de origem, limite de corpo, rate limit e fila limitada que serializa close/submit. Rotas ainda sem domínio, inclusive login/logout, respondem indisponibilidade explícita neste bootstrap incremental.

O coordenador resolve sessão, deriva ator/tenant, verifica proprietário não demo, contato e vínculo do UUID. Revalida autorização após consulta remota e dentro da transação. Normaliza evidence antes do digest. UUID externa, sequência e identidade da autoridade permanecem distintas. Somente decisão original registrada em WeakMap seleciona a identidade derivada da instalação, tenant, ator, operação e UUID.

Concessão, auditoria, resultado terminal e journal ficam na mesma transação. O helper legado foi extraído em variantes que exigem transação aberta, preservando os chamadores antigos. O callback privado usa SQL autorizado e savepoint interno para rejected sem concessão parcial. A propriedade da transação é verificada antes/depois do callback síncrono; guards por statement mantêm scope e transação ativos sem liberar o marcador externo durante o savepoint interno. Callbacks legados mantêm verificação de propriedade por statement. QA revisou esse recorte sem achado bloqueante inicial.

## Validação

- Contexto principal: 21/21, incluindo CLI → HTTP normal → codec canônico controlado → autorização → scope controlado → banco real → autoridade controlada.
- Repetição com conteúdo normalizado igual não reserva novamente; divergência conflita. Rejected é terminal; close anterior cria tombstone. Outro ator/contato recebe 404; sessão expirada é recusada e sessão renovada consulta o resultado.
- Confirmação perdida seguida de reconciliação e reabertura devolve resultado persistido: uma reserva, uma auditoria, um resultado e uma entrada do journal.
- Codec: quatro testes de bytes não canônicos, chaves duplicadas, frames concatenados, tamanho, sequência, resposta cruzada e loaders fora do supervisor. Com consent-api/consent-ledger: 25/25.
- Empacotador do entrypoint real: 19/19, sem ampliar builtins ou permitir codegen.
- Suíte completa: 1.742 testes, 1.724 aprovados, 18 opt-ins pulados, zero falhas; `/tmp/posta-fd7-full.log`.
- Lint passou com quatro informações preexistentes; typecheck e build passaram. Logs `/tmp/posta-fd7-{lint,typecheck,build}-current.log`.

Faltam FD7 autenticado entre processos, pacote/papel da aplicação, lifecycle de sessão migrado, reinício de geração com recursos preservados e matriz de morte das pontas. O sucesso systemd anterior usou entrada temporariamente adaptada e tem alcance separado. Nenhum envio ou chamada AWS foi realizado.

## Arquivos

Hashes deste recorte: `operational-domain-consent-20261202-hashes.json`. Estes bytes posteriores substituem os hashes anteriores dos módulos JS no relatório de escopo/main. Revisão independente: `recovery-ledger-domain-independent-20261202.md` e `tests/qa_recovery_publication_test.py` (67 testes Node e 16 de recuperação aprovados, segundo QA).

- server/consent-operations.mjs
- server/session-identity.mjs
- server/intake/operational-consent-domain.mjs
- server/intake/operational-main-coordinator-context-engine.mjs
- server/intake/operational-main-coordinator-context.mjs
- server/intake/operational-supervisor-scope.mjs
- server/intake/async-commit-executor-engine.mjs
- server/intake/operational-domain-channel.mjs
- server/intake/operational-domain-coordinator.mjs
- server/operational-application.mjs
- scripts/posta-intake-coordinator-context.mjs
- scripts/posta-operational-application.mjs
- scripts/consent-operation-cli.mjs
- tests/helpers/domain-channel-pair.mjs
- tests/operational-domain-channel.test.mjs
- tests/operational-main-coordinator-context.test.mjs
- docs/qa/operational-domain-consent-20261202.md
- docs/stories/1.1.story.md
