# Lote autenticado 0016 — marco para QA, 2026-12-03

## Resultado

O passo `batch` pode usar o executor de readset completo somente quando a decisão original seleciona o schema real 0016. `initial` e `publish` permanecem no fluxo integral. O lote utiliza oito instruções SQL fixas, provas refeitas após reserva/observação, fences, savepoint privado, conclusão de uso único e comparação de todos os OLD/NEW com o modelo de transições existente. Nenhuma flag externa seleciona esse caminho.

**AC9 não aprovado.** Ainda se lê a linha física integral de `campaign_revisions` para provar o parent da FK de `campaign_job_approvals.revision`. Seu payload cresce com o público. Essa leitura está presente antes e depois da reserva; não foi substituída por inferência a partir do sidecar ou pela aceitação da constraint SQLite. A futura projeção de presença da FK depende do contrato arquitetural e de provas adicionais.

## Cobertura

| Escrita | Evidência anterior e efeito conferido |
| --- | --- |
| Scope | Singleton ausente, nonce privado estável, intenção/materialização/fase/raiz/validação ativa; INSERT e DELETE exatos na mesma transação. |
| Staged binding | Ausência da PK job e UNIQUE intenção/contato; header building, membro autenticado, contato, época corrente e supressão ausente. |
| Job | IDs/tokens gerados na decisão antes das provas e reutilizados; ausência global de id, token HMAC e campanha/contato/modo. Os joins dos guards de colisão não encontram jobs antigos nessas chaves. |
| Consentimento | Ausência de binding, parent de época provado; job e sidecar recém-inseridos com retorno síncrono `changes===1` e imagens incluídas no delta exato. |
| Aprovação | Ausência do binding; revisão física integral provada; compact, sidecar, validação ativa, página concluída e membro provados; job novo conferido no delta. |
| Contadores | Linhas antigas de campanha/intenção/quota autenticadas; ordem e valores de todas as alterações indiretas conferidos, inclusive quota sem mudança e aritmética segura. |
| Header/certificado | Estado, identidade, rodada, cursor e contagens provados; CAS `changes===1`; progresso e retorno derivados das mesmas linhas, sem novo SELECT bruto no writer. |

O compilador de build executa e valida as migrations canônicas até 0016 e emite o digest do catálogo das dez tabelas modificadas, incluindo triggers, índices, constraints e FKs. O runtime não importa objetos de migration. A pinagem geral de schema/captura continua obrigatória. Um catálogo diferente não emite fastpath; fixtures parciais antigas continuam no caminho integral. Alterações futuras de guards, inclusive pela 0017, exigem revisão e novo pin explícito.

## Testes e limites dos artefatos

- Node22.23.5/Linux: **2/2 PASS**, `/tmp/posta-stage-batch-fastpath.log`, 208,41s. Inclui geração com schema completo 0016, 129 destinatários, reproof antes/depois de reserve, zero `integrity_check` no batch, confirmação perdida, sessão antiga recusada, recovery-only sem nova reserva e publicação integral. Ao final: 129 jobs/tokens/bindings únicos, quota129, head7 e scope vazio. O tempo inclui preparação, auditorias de reabertura e recovery; não é benchmark de latência.
- Contraprova adicional do catálogo: **1/1 PASS**, `/tmp/posta-batch-schema-final.log`. O catálogo completo é aceito; trigger adicional não revisado e fixture parcial são recusados para fastpath.
- Regressões Node22: **13/13 PASS**, `/tmp/posta-batch-fastpath-regressions.log`: batch readset/modelo, certificado, QA ciclo de certificado, executor compacto e QA status0016.
- `npm run lint`, `npm run typecheck`: PASS. Logs `/tmp/posta-batch-fastpath-lint-final.log`, `/tmp/posta-batch-fastpath-typecheck.log`. Empacotamento **19/19 PASS**, `/tmp/posta-batch-fastpath-package-final.log`; corrigiu-se um nome reservado no módulo novo, sem alterar a política do empacotador.
- Depois dessas execuções foi acrescentada a recusa explícita de IDs/tokens repetidos dentro da decisão privada, antes da escrita. Lint/sintaxe passaram; a próxima rodada integrada/QA deve incluir os bytes finais do manifesto.

O harness recebeu `--reviewed-batch-0016`, preservando o perfil anterior por padrão. Esse perfil usa o schema completo, necessário para selecionar o caminho novo. **Benchmark ainda não executado:** o graph compartilhado de controles de fila está em edição por desenvolvimento. A comparação planejada usa o mesmo snapshot e perfil3/129, com controle temporário que força apenas batch a usar auditoria integral; nenhuma fonte produtiva será alterada para o controle.

QA independente desta extensão, suíte geral convergida e medição concorrente permanecem pendentes. Os testes acima antecedem futuras alterações de controles; o manifesto registra os bytes no handoff. Executor e fixture são compartilhados com desenvolvimento e não devem ser considerados congelados para a futura release sem reconferir os hashes. Nenhum processo deste agente continua ativo. Nenhuma operação AWS/envio foi executada e nenhum exercício anteriormente bloqueado foi repetido.

## File List

- `scripts/compile-stage-batch-schema.mjs`
- `server/intake/stage-batch-schema-compiled.mjs`
- `server/intake/stage-batch-write-schema-v2.mjs`
- `server/intake/stage-batch-write-v2.mjs`
- `server/intake/schedule-materialization-v2.mjs`
- `server/intake/main-checkpoint-v2-gateway.mjs`
- `server/intake/async-commit-executor-engine.mjs` (import e SQL exato do step batch)
- `tests/helpers/operational-main-v3-fixture.mjs` (opção reviewedBatchSchema, defaults preservados)
- `tests/stage-batch-fastpath-v2.test.mjs`
- `tests/bench/schedule-compact-http-child.mjs`
- `tests/bench/schedule-compact-http-workload.mjs`
- `docs/qa/stage-batch-fastpath-v2-20261203.md` e `.sha256`
- `docs/stories/1.2.story.md`
