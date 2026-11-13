# Story 1.1 — Rechecagem independente do fence no envio V2

**Data:** 2026-11-05  
**Resultado:** PASS parcial para o caso de microtarefas do [parecer anterior](story-1.1-send-v2-fence-independent-20261105.md); não é gate de integração ou operação.

O fluxo agora exige uma capability e um verificador síncrono, consulta a mesma geração antes da operação, antes/depois da confirmação e solicita nova verificação imediatamente antes do commit do resultado. Com guarda e verificador sintéticos coerentes, uma guarda que invoca o callback e retorna antes de sua conclusão não confirma `accepted` nem `uncertain` quando o adaptador retorna Promise imediatamente resolvida ou rejeitada. Uma capability distinta da reconhecida pelo verificador foi recusada antes do claim. A suíte `node --test tests/maintenance-v2.test.mjs` passou **32/32**, exit 0, incluindo SQLite temporário e fronteiras de commit.

Uma verificação adicional usou colaboradores fake mínimos: se `verifySendFence` afirmar falsamente `valid:true`, `held:true` e a mesma geração mesmo depois de a guarda abandonar o lock, o fluxo aceita e conclui a tentativa. Isso demonstra a fronteira de confiança declarada do módulo: um verificador injetado desonesto não é prova de posse. Não demonstra bypass HTTP nem existência de verificador operacional.

## Limites para integração

- Consultas antes e depois do commit não impedem que a exclusão seja perdida **durante** o commit ou entre a última verificação e o início da chamada externa. A garantia exige exclusão que permaneça válida durante as seções críticas, ou enforcement atômico no recurso, conforme ADR-014/017.
- `maintenance.finish` ainda aceita `beforeCommit` omitido e as primitivas V2 são diretamente chamáveis por composição confiável. É necessário provar que todo caminho operacional usa a composição obrigatória e não há bypass antes de habilitar envio.
- Se a confirmação no banco acontecer e a verificação seguinte falhar, não se pode inferir rollback; a resolução precisa consultar e reconciliar o estado persistido. A suíte exercita falha antes de commit, não prova falha física nem fence real.
- A guarda, a autoridade, identidade do host e a separação de credenciais ainda não foram implementadas ou verificadas no servidor. Nenhum provedor, rede externa ou dado operacional foi usado nesta revisão.

## SHA-256

| Arquivo | SHA-256 |
| --- | --- |
| `server/send-v2-flow.mjs` | `66e134e73fcb7ff101c770e974badbb7a51b5f28c23dfba426e1d33c201db17e` |
| `server/maintenance-v2.mjs` | `8e1a334ac756d673b542a98cacdc390b008dcd3f24ddb3f2fae0f4ccbc5a6cb9` |
| `tests/maintenance-v2.test.mjs` | `1faf96fb4da0a56568a4a7713c27662e04ed9e27677633f950b189ccaad314c7` |
