# Rechecagem final documental — ADR-016

**Data:** 2026-11-05  
**Resultado:** PASS limitado ao tratamento documental do achado de `uncertain`; implementação local de 0004 condicionada à validação independente e estabilização dos bytes da 0003 e ao lifecycle de story aplicável. Não é gate de operação.  
**Escopo:** rechecagem estática da ADR contra [parecer anterior](adr-016-independent-recheck-20261105.md); sem testes, acesso a base operacional, rede ou implantação.

O contrato agora estabelece imutabilidade de `uncertain` contra UPDATE, DELETE e REPLACE de registros e pais, inclusive FKs desligadas; não permite transformar a ausência de evidência de provedor em prova de que uma chamada não ocorreu. `prepared` após reinício permanece bloqueante. A inspeção e qualquer gate futuro devem classificar ambas as situações, inclusive com operação encerrada, job `failed` e `drained:true`; a solução exige testes de concorrência e snapshot transacional. Uma eventual reconciliação ou exceção depende de contrato e evidência próprios e não implica autorização de retry.

A sequência de migração continua condicionada à 0003 validada, schema e checksum final revisados, preflight, snapshots e auditoria compatíveis. O hash da 0003 mudou desde o parecer anterior; este parecer não revisa nem aprova seus novos bytes. A presença do arquivo não prova migration aplicada em produção. Após validar e estabilizar 0003, a 0004 pode ser preparada localmente segundo os critérios da ADR, sem alterar checksum passado ou dados reais; implementação e testes precisam de revisão independente própria. Ainda faltam autoridade, isolamento e fencing efetivos, cobertura durável de eventos e evidência operacional antes de qualquer saída de manutenção ou envio.

| Arquivo | SHA-256 observado |
| --- | --- |
| `docs/architecture/decisions/ADR-016-identidade-operacoes-e-tentativas.md` | `044feb58038b6e5f651fd3505fc1b5238659a1e54be99496ee9c728451351f32` |
| `server/migrations/0003-sns-event-identity.mjs` | `719c63702ed53c18005d16322689ff4e1260e7968d95b1a9581f71c682a36544` |
| `server/migrations/runner.mjs` | `fea0dcd30e6c924a2fdd5aaf460ff9e1c9a50238bd61abf6a044d1ba1fcef73a` |

Estes hashes identificam os bytes inspecionados; alterações posteriores exigem nova rechecagem. Não se concede liberação de produção, migração operacional ou envio.
