# Revisão independente — ADR-016, atribuição de operações

**Data:** 2026-11-05  
**Resultado:** CONCERNS para implementação; não é gate operacional.  
**Escopo:** revisão estática da ADR, do bootstrap, middleware HTTP, worker, envio de teste, runner, backup e leitor de manutenção. Nenhuma base operacional foi acessada e nenhum código de execução foi alterado.

## 1. HIGH — `uncertain` não pode virar nova tentativa apenas por não ser `prepared`

A ADR exige índice único parcial para uma tentativa `prepared` por job e determina que um resultado incerto nunca seja repetido automaticamente. O índice proposto, sozinho, permite uma nova linha `prepared` depois que a tentativa anterior passou a `uncertain`. Também não especifica qual transição ou evidência autoriza uma nova tentativa para o mesmo job. A implementação precisa recusar **qualquer** nova tentativa enquanto existir `prepared` ou `uncertain` não reconciliada, inclusive em processos distintos, com verificação sob o mesmo `BEGIN IMMEDIATE` do claim/insert e controle equivalente para `ses-test`. Uma eventual autorização futura deve ser uma decisão auditável explícita e não ser inventada nesta migration. Testar concorrência, reinício, tentativas antigas `uncertain`, alteração de estado entre leituras e bypass com foreign keys desativadas. O índice parcial continua útil, mas não satisfaz o invariante completo.

## 2. HIGH — vínculo de tentativa a job e tenant precisa ser verificável mesmo com FKs desligadas

O contrato diz que `tenant_id` e `job_id` correspondem ao job e exige guardas mesmo com `PRAGMA foreign_keys=OFF`, mas não define como impedir que uma tentativa aponte para job de outro tenant, job inexistente ou operação encerrada em INSERT **e UPDATE**, nem como impedir alteração/exclusão dos pais que tornaria o histórico órfão. `jobs` tem `id` como chave primária e `tenant` separado; uma FK apenas por `job_id` não demonstra igualdade de tenant. Exigir constraints e triggers explícitos, com contrato para INSERT, UPDATE e DELETE em ambos os lados, e validar mudanças de status/parentes com `foreign_keys` ON e OFF. Dados anteriores a 0003 não podem ser modificados silenciosamente. Os testes precisam mostrar que as guardas preservam os fluxos autorizados de contato/campanha e não tratam dados legados como tentativas V2.

## 3. MEDIUM — capacidade da operação precisa atravessar o middleware até o `send-test`

O middleware atual recebe apenas uma função `release()` de `acquireOperation`; a rota `send-test` não recebe identidade de operação. A ADR exige vincular a tentativa ao lease HTTP correto, mas não descreve explicitamente o mecanismo de passagem do identificador/capacidade interna nem sua revogação no encerramento. O desenho deve especificar uma capability não serializável vinculada à requisição admitida, preservada até a conclusão do handler assíncrono e inacessível pelo corpo, URL, cabeçalhos e sessão. A operação não pode ser encerrada enquanto houver tentativa `prepared`, nem ocorrer envio após falha de admissão. Testar requisições concorrentes, abortos e resposta terminada com handler ainda em voo, tentativa de usar capability de outra requisição e falha da finalização sem apagar o lease. A capability identifica contexto cooperante, não constitui fencing.

## Compatibilidade e limites adicionais

- `createStore` abre `startup` antes de DDL no banco existente; o bootstrap de banco novo faz DDL antes de obter o lease. A exigência de 0003 antes de qualquer escrita requer sequência de bootstrap e CLI testadas explicitamente. A ADR já reconhece essa pendência; não presumir que a migration isolada a resolva.
- O runner captura grupos de tabelas conhecidos e compara hash do backup anterior; snapshots de 0002 e 0003 não devem ser comparados como se tivessem o mesmo catálogo. A ADR exige comparação por versão e proteção das novas tabelas, o que é adequado, mas precisa ser comprovado com restauração e histórico representativos. Não alterar checksums 0001/0002.
- Cada requisição HTTP atualmente adquire lease, inclusive rotas públicas e leituras. Registrar uma linha histórica para toda requisição adiciona escritas e crescimento contínuo; medir carga e armazenamento e definir gestão de capacidade/alertas sem apagar registros automaticamente na ausência de política de retenção. Não registrar token, email, conteúdo ou caminho de requisição.
- A verificação no claim e imediatamente antes do adaptador não cerca um processo suspenso entre verificação e chamada. A ADR corretamente depende da barreira e do isolamento efetivos da ADR-014; IDs, PIDs e relógio não são prova de contenção externa.
- A emissão de 503 para pedidos durante manutenção não prova recepção nem retry; esta ADR não supre a entrada durável da Story 0.2. Não promover 1.1/0.2 nem abrir gates de envio com base nesta revisão.

## Proveniência

| Arquivo | SHA-256 |
| --- | --- |
| `docs/architecture/decisions/ADR-016-identidade-operacoes-e-tentativas.md` | `066d521e4d2f391c1ec088f3a69496cf413a2f950059f4c515c9523800150cb9` |
| `server/maintenance.mjs` | `133274a6e25c7de9bdbfae8a0aa3b233781dd37b20fef9c20d92109338455d7c` |
| `server/app.mjs` | `63e211465f477ab1312b730d184cd6b943fc59446090f687e838649467c9902e` |
| `server/migrations/runner.mjs` | `37562760303078c2fca6e3434974b226d0010790290d028e24927399a5ddc17d` |

Revisão estática: nenhum teste ou implantação executado. Mudanças concorrentes nos arquivos invalidam estes hashes e exigem nova revisão.
