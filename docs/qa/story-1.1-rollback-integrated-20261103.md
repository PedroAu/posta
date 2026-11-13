# Story 1.1 — ensaio integrado parcial de restauração e confinamento

**Data:** 2026-11-03  
**Resultado:** restauração sintética e leitor integrados passaram; confinamento e rollback funcional da release anterior **não comprovados**.

## Backup, manifesto, restauração e auditoria

O teste `node --test tests/approval-audit-readonly.test.mjs` criou uma fixture temporária com duas organizações, usuários, sessões sintéticas, contato, campanha, job, revisão, membro, aprovação e vínculo. Aplicou o catálogo atual em banco temporário e, sob `BEGIN IMMEDIATE`, produziu backup com o mecanismo `createPreMutationBackup` e manifesto. Conferiu SHA-256 dos bytes, schema `0002` registrado e `integrity_check=ok`, restaurou por SQLite backup API em outro arquivo e comparou conteúdo de todas as linhas das tabelas de negócio, ledger, revisões, membros, aprovações e vínculos. A restauração passou no `integrity_check`; o leitor autenticado sobre a mesma cópia devolveu exatamente o resultado anterior e rejeitou sessão expirada e tenant diferente. A escrita via conexão somente leitura foi recusada.

Resultado: **1/1 teste passou**, seguido de lint e typecheck aprovados. O teste não demonstra durabilidade contra perda de energia, contenção de processos ou funcionamento de release antiga. Dados criados eram sintéticos e os diretórios temporários foram removidos.

## Canário de rede

Um processo Node inofensivo foi executado com `sandbox-exec -p '(version 1)(allow default)(deny network*)'` e tentou abrir um listener em `127.0.0.1`. A tentativa recebeu `EPERM` e o canário retornou 0. Isso demonstra apenas que **a abertura desse listener local foi negada nesse processo e perfil**. Não é prova de bloqueio de todo acesso a rede/filesystem, de isolamento de descendentes, da ausência de scheduler, de GET-only ou da segurança de `sandbox-exec` (que é deprecated). Nenhum pacote antigo foi executado.

Um segundo canário usou um perfil independente que nega leitura do `README.md` do workspace; `/bin/cat` recebeu `Operation not permitted` e retornou 1. A regra isolada não prova negação de leitura de outros arquivos nem isolamento completo; nenhuma política única combinada foi validada.

## Gate de release anterior

A [ADR-004](../architecture/decisions/ADR-004-confinamento-rollback.md) exige comprovar, antes de executar o entry point antigo, o bloqueio do worker, de escritas e de rede, o controle de ingressos e a fidelidade do artefato. O pacote antigo inicia `setInterval` e realiza escritas na inicialização; o canário de listener não desativa esses caminhos. **O gate permanece não atendido.** Nenhuma release antiga foi iniciada, nem se comprovou sua compatibilidade com `0002`. Qualquer wrapper que desative timers altera o ambiente e requer revisão; importar apenas componentes não equivale a iniciar a release. Não se declara rollback funcional aprovado.

## Identidade dos bytes usados

| Arquivo | SHA-256 |
| --- | --- |
| `tests/approval-audit-readonly.test.mjs` | `f2a54392f6ae8107b6d843bbfb5745b904a23ef84e9a81485158a3a18f7a2f2e` |
| `server/migrations/0002-campaign-approval.mjs` | `994e0af0a624eee20b6c403b7e50c5952a22b26fc0513a514ee754f129da2c67` |
| `server/migrations/runner.mjs` | `4dd30b094c31a6455c9fc211bfe657f34b36e47bacc39790eb09899fa28a03fa` |
| `scripts/approval-audit-readonly.mjs` | `8db5c91d0563ca66972624413c06f0c7c12d8fec33bda820dab4b2394e89b2a3` |
| `scripts/backup-sqlite.py` | `f50f573779c753d8cd4fd37d3bf932e6b7820f43253101d2ec159d0ba911f4a5` |

Evidências aplicam-se apenas aos bytes acima e ao ambiente local. Banco operacional, arquivos de ambiente, provedor e rede externa não foram acessados.
