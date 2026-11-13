# QA independente — bytes do catálogo do spool

**Data:** 2026-11-05  
**Resultado:** PASS parcial nos cenários de bytes do parecer anterior.  
**Escopo:** Node 22.23.3, SQLite em arquivos temporários e dados sintéticos. Nenhuma consulta AWS ou alteração operacional.

O [parecer anterior](story-0.5-spool-schema-ledger-independent-20261105.md) reproduziu aceitação de bytes após NUL em `sqlite_schema.sql`. A versão examinada recupera os campos do catálogo como classe SQLite e bytes BLOB, recusa NUL e UTF-8 inválido, e valida separadamente os autoíndices esperados. Repeti a reprodução independentemente com `PRAGMA writable_schema=ON` em fixtures isoladas:

| Objeto / campo adulterado | Sufixo | Na conexão atual | Após reabertura |
| --- | --- | --- | --- |
| `intake_spool_intents.sql` | `006576696C` | Recusado | Recusado |
| `intake_spool_intents.sql` | `80` | Recusado | Recusado |
| `intake_spool_intents.name` | `00` | Recusado | Recusado |
| `intake_spool_intents.tbl_name` | `80` | Recusado | Recusado |
| `intake_material_guard_key_id_uniq.sql` | `00` | Recusado | Recusado |

`npx --offline --yes node@22.23.3 --test tests/intake-schema-catalog-integrity.test.mjs tests/intake-spool-checkpoint.test.mjs tests/intake-managed-schema.test.mjs` passou **18/18**, exit 0. A suíte inclui testes adicionais para campo `type`, barreira, SQL nulo e nomes duplicados. O módulo de checkpoint continua na versão 2 e retorna `clean:false`.

**Limites:** os casos exercitam corrupção/SQL privilegiado de fixture; não demonstram exploração HTTP. Esta revisão não prova isolamento do arquivo, fencing durante commits, proteção contra escrita por processos privilegiados, integridade após a fotografia ou autoridade externa. A ordenação pode consumir recursos SQLite antes dos limites de streaming, como documentado no módulo. Nenhuma autorização de ACK ou operação decorre deste parecer.

## Proveniência

| Arquivo | SHA-256 |
| --- | --- |
| `server/intake/spool-schema.mjs` | `da6206c5c5e0c69bffe24a610babe6030e68e4a3d45d0af46dfc62b7bb4b2563` |
| `server/intake/spool-checkpoint.mjs` | `3bd43ee3c3819ce0650d662f18bb47c1c949494c855aee44f1a631442bad284e` |
| `tests/intake-schema-catalog-integrity.test.mjs` | `0bbf208fe73f51a6914466f795a2436fb417441682c3d984a85b1c746f76afd1` |
| `tests/intake-spool-checkpoint.test.mjs` | `f80a25ffcf28eac429049c14be1ecb84fda1d774a23f23bd8b13c4966c6f1df3` |
