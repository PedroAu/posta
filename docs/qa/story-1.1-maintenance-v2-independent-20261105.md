# Story 1.1 — revisão independente do módulo de manutenção V2

- **Data:** 2026-11-05
- **Resultado:** PASS parcial dos cenários examinados; **não é gate de integração ou operação**.
- **Escopo:** banco SQLite temporário, dados sintéticos, sessão e transporte locais; sem provedor externo nem banco operacional.

## Verificações

`node --test tests/maintenance-v2.test.mjs` terminou com **7/7 testes, exit 0**. Os testes exercitam vínculo entre lease, claim e tentativa, encerramento, erro ao gravar tentativa ou resultado, manutenção ativa e bloqueio de nova tentativa com estado incerto. A supressão depois do claim bloqueia `markStarted`.

Em ensaio independente com a fixture e migration até 0004, verifiquei 11 asserções: uma capacidade de uma instância não é aceita por outra; tenant estrangeiro não cria tentativa; capacidade de tentativa de outra instância é recusada; revogar consentimento após claim impede `markStarted`; encerrar como `not_started` suprime o job e registra o resultado; lease encerrado não autoriza novo claim. Nenhuma chamada ao transporte ocorreu. O teste usa servidor HTTP em loopback e SQLite em diretório temporário; não faz conexão a serviços externos.

A leitura de `requireApprovedJob` confirma que, no caminho examinado, `markStarted` consulta novamente contato inscrito, consentimento, supressão, aprovação, janela, conteúdo e vínculo. Isto só prova a checagem antes de retornar de `markStarted`, não a exclusão de uma alteração ou interrupção antes da chamada ao provedor.

## Limites para integração

- `createMaintenanceV2` ainda não é usado pelo bootstrap, worker ou teste SES; identidade de instalação/host/boot vem de composição confiável, mas não é atestada por este módulo.
- `markStarted` registra o início apenas na memória do processo; o próprio módulo declara que isso não cerca processo suspenso nem autoriza a chamada externa. Uma capability e callbacks internos não comprovam fencing real.
- O estado `prepared` bloqueia novas tentativas e impede liberação da operação; `uncertain` bloqueia novos claims mesmo após fechamento. Não há reconciliação operacional de órfãos ou prova de que todos os caminhos de envio usam V2.
- Os ensaios não cobrem crash físico, revogação atômica de fence durante commit, controle de relógio operacional, integração de send-test, alteração concorrente após a última verificação e antes da chamada externa, ou o gate conjunto de descadastros/eventos. `clean` e saída de manutenção não estão provados.

## Hashes SHA-256

| Arquivo | Hash |
| --- | --- |
| `server/maintenance-v2.mjs` | `f087d12249585950d54a41acf48d224ea5ab95659a255df1fd1d65225bc6ffc2` |
| `tests/maintenance-v2.test.mjs` | `7ee70e61d74883d70f925da76081a39cdc078058f04b54e7ec00e570fd6be894` |
| `server/migrations/0004-maintenance-attribution.mjs` | `b51f4ba99afe976e5cb577497080b01f2483702531de28a3e73404d3ed36085a` |
| `server/campaign-approvals.mjs` | `f630687d6dd4cb9602f05aca1f171d1b517b9c1a65b1d3cf324e40d9fe41534d` |

Nenhum runtime, base operacional, provedor, gate de envio ou ambiente publicado foi alterado por esta revisão.
