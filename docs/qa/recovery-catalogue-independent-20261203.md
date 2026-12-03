# QA independente — reconhecimento offline do catálogo 0018

Data:03/12/2026. Freeze recebido de @devops antes dos testes. **27/27 PASS**, sem skips, Node22.23.5/Linux UID1000, sem rede, concorrência1,16,697s. Biome do arquivo QA PASS. Nenhum defeito confirmado no recorte; nenhuma fonte de produção alterada por QA.

## Revisão do contrato

`token-reference-snapshot` tenta primeiro `0018.validateSchema`, que compara o hash de todo o catálogo ao alvo compilado. Sua cadeia de compatibilidade antiga também valida catálogos completos; não aceita objetos extras por cair em uma versão anterior. A conexão precisa estar em transação e sem namespace adicional. As APIs experimentais de token/índice continuam recusadas quando NODE_ENV é production.

Workspace e replay incluem versões0010–0018 explicitamente, exigindo em conjunto `catalogVerified===true` e `operationalReady===false` do inspetor offline. Assim a mudança no replay também reconhece0016/17 anteriormente ausentes da sua lista, usando o mesmo inspetor. A inspeção abre snapshot imutável, só leitura, recusa WAL/SHM e confere identidade/estabilidade do arquivo. Flags de admission/ACK/send/promotion permanecem falsas nos resultados; reconhecer uma cópia não concede autoridade corrente. O plano selado `main-checkpoint-v2-migration-plan.mjs` continua com targetSchemaVersion0013 e o contrato de migração retorna admission:false/send:false. Não há seleção produtiva0018 por este patch.

## Testes independentes

Arquivo `tests/qa-recovery-catalogue-0018.test.mjs`, dois casos:

- Em catálogo0018 válido com job/consentimento sintéticos, adicionar coluna à identidade, retirar sua guarda de update ou adicionar índice não catalogado faz captura e índice de token recusarem. Rollback da alteração restaura a referência exata. A captura/índice não aumentam total_changes; o índice não permite ACK. Mudar NODE_ENV para production mantém ambas as APIs fechadas.
- Inspeção positiva do snapshot retorna somente0018/verificado/operationalReady:false e deixa todos os bytes intactos. O predicado de compatibilidade recusa versão0019 e0018 com pendência0019. Um índice adicional persistido também é recusado pelo inspetor sem alterar os bytes do arquivo. A prova de versão futura usa o predicado de compatibilidade real; não se inseriu migração fictícia nem se manipulou ledger. A prova em SQLite cobre DDL futuro/desconhecido.

Os25 casos existentes repetidos cobrem o novo token0018, workspace/replay em cópia, catálogos vazio/parcial/checksum divergente, pins/permissões/inodes e resultados fechados. Os testes com nomes de unit/systemd neste conjunto incluem verificações de artefatos e contratos; esta rodada não iniciou um novo ensaio systemd. Não confundir esses testes com prova de serviço implantado.

Comando: `docker run --rm --network none --pids-limit 32 --user 1000:1000 -v /Users/pedroaugusto/Documents/Pedro/Emails:/workspace:ro -w /workspace node:22.23.5-bookworm node --test --test-concurrency=1 tests/qa-recovery-catalogue-0018.test.mjs tests/intake-token-reference-0018.test.mjs tests/operational-recovery-only.test.mjs tests/operational-closed-recovery-replay.test.mjs`.

Log: `/tmp/posta-qa-recovery-catalogue0018.log`. Dez hashes do handoff `recovery-offline-catalogue-0018-20261203.json` conferidos antes/depois. Manifesto QA anexo captura fontes e evidências desta rodada.

## Limites

Revisão funcional de leitores offline e replay em cópias, com dados/chaves/autoridade de teste. Não prova freshness/continuidade externa, witness, IAM/AWS, autorização de recuperação operacional, migração selada0018 ou entrega. Gates gerais permanecem sob coordenação. Nenhum envio, benchmark longo ou ação anteriormente bloqueada por revisão automática foi repetido ou adaptado. AC9 permanece pendente.

File List QA: `tests/qa-recovery-catalogue-0018.test.mjs`, este relatório, `docs/qa/recovery-catalogue-independent-20261203-hashes.json`, bloco próprio QA da Story1.1.
