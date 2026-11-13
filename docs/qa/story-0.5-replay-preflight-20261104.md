# QA preliminar — persistência e replay da Story 0.5

**Data:** 2026-11-04  
**Veredito:** FAIL para integração ou conclusão da story; revisão parcial, não é gate formal.  
**Escopo:** código privado ainda não ligado a receptor, worker ou dados operacionais; fixtures SQLite sintéticas.

## Evidência

- `node --test tests/intake-u64.test.mjs tests/intake-envelope.test.mjs tests/intake-spool-store.test.mjs tests/intake-replay.test.mjs`: **23/23**, sem skips.
- A suíte cobre regressões dos três achados anteriores: isolamento de entrega de descadastro por tenant, recusa de mudança da chave de deduplicação e quarentena quando uma duplicata encontra envelope corrompido. A validação é dos casos presentes nos testes, não certifica todos os ambientes ou concorrência operacional.
- `server/intake/spool-store.mjs`: SHA-256 `e08bf69892bb35fab0302436c9fb98e39b5b31b1beb8612aad9dee274a31573c`.
- `server/intake/replay.mjs`: SHA-256 `4680f9a6d40b47ec5bd8dafa8a67e64bbab59cb3dd9858f9ee23e410f4768de4`.
- `server/intake/envelope.mjs`: SHA-256 `9eb48c6744a3584844621c236bb07f5e2fc7ace212b9ebed63c42789fb4e1189`.
- `tests/intake-replay.test.mjs`: SHA-256 `0f0edbf661115c1f01abb3e4e6963d17ba9367e35aaa282735b9018edb7545c7`.

## HIGH — corrupção de envelope no replay não impede estado limpo

Em `createUnsubscribeReplay`, a chamada `spoolStore.read(intentId)` pode falhar na autenticação AEAD antes de `quarantine(intentId)` ser chamada. Reprodução em dois bancos SQLite `:memory:`: criar uma intenção sintética, substituir sua tag por 16 bytes inválidos e executar `replay`.

```json
{"error":"envelope authentication failed","state":"pending","status":{"clean":true}}
```

Nenhum efeito foi aplicado na reprodução. Contudo, o erro deixa a intenção pendente e `clean=true`, contrariando a ADR-011, que exige quarentena/bloqueio para tag inválida e não permite declarar reconciliação limpa com falha pendente. Um consumidor futuro não pode usar esse status para autorizar retomada. Este achado não demonstra ACK HTTP ou envio real, pois ainda não há integração.

**Ação:** autenticar/validar e persistir falha de forma a deixar a identidade bloqueada e a reconciliação não limpa; falha ao registrar quarentena deve continuar fail-closed. Cobrir tag, ciphertext, chave ausente e falha da própria transação de quarentena, inclusive reabertura e retry. Distinguir erro recuperável de indisponibilidade de chave de corrupção, sem liberar indevidamente.

## Limitações adicionais para integração

- A conexão do spool, o `spoolStore`, o lock por identidade e a identidade dos arquivos são fornecidos por composição confiável; ainda não há factory/fencing operacional que prove que todos apontem para os mesmos recursos. O código não deve receber essas capacidades de entradas não confiáveis.
- As tabelas de época, efeitos e marcadores usadas pelo replay existem nos testes, não em migration operacional revisada. O processamento SNS, quotas completas/WAL, gestão real e recuperação de chaves, prova de isolamento dos processos e crash multiprocesso continuam pendentes.
- Testes de falha entre commits usam fixtures e falhas controladas; não comprovam perda física de energia, RPO, recuperação de chaves ou acesso à base implantada.
- Esta revisão não alterou código, story, `.env`, banco operacional, provedor ou gates, e não realizou envio ou deploy.

## Próximo passo

Corrigir a falha de quarentena e adicionar testes; revisar os novos bytes e só depois avaliar integração com factory, schema real e receptor. Manter Story 0.5 em desenvolvimento.
