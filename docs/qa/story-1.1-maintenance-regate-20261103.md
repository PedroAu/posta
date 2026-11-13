# Story 1.1 — revisão independente de contenção e recuperação forward

**Data:** 2026-11-03  
**Revisor:** QA independente  
**Veredito:** FAIL para conclusão da recuperação operacional; controles de contenção cooperante passaram nos cenários locais abaixo. Esta revisão não é o gate formal de toda a story.

## Achado principal

**REC-001 — recuperação não dispõe de retomada segura nem reconciliação de leases órfãos.** `server/maintenance.mjs` só fornece ativação, consulta e aquisição/liberação da operação pelo próprio processo; `scripts/maintenance-control.mjs` só oferece `status` e `activate`. Uma queda de processo deixa lease durável sem dono executável, impede `drained` e não possui procedimento ou comando implementado para verificar e reconciliar essa operação. Mesmo quando não há lease, não há transição implementada para desativar manutenção. A documentação reconhece expressamente ambas as limitações. Isso preserva o estado fechado, porém não demonstra que o operador possa concluir a recuperação e retornar o serviço a uma condição utilizável.

**Ação recomendada:** projetar e testar uma reconciliação auditável, explícita e fail-closed de operações órfãs e um procedimento de saída de manutenção que valide integridade, ledger, ausência de processamento/leases, reconciliação de resultados ambíguos e autorização apropriada. A reativação não deve habilitar envio automaticamente; o comportamento das instâncias iniciadas em manutenção requer reinício documentado. Não remover leases ou atualizar `meta` diretamente como atalho.

## Verificações locais

- `node --test tests/maintenance-containment.test.mjs tests/forward-recovery-drill.test.mjs tests/approval-audit-forward-versions.test.mjs`: **7/7 PASS**. Cobrem ativação enquanto adaptador sintético está em voo, bloqueio de novo ingresso/tick, drenagem ao término, lease órfã, reinício em manutenção, gate do runner, backup/manifesto/restauração e correção sintética `0003`.
- `npm run lint`, `npm run typecheck`, `npm test` e `npm run build`: **exit 0** na revisão. Saída da suíte foi truncada na captura, portanto não é declarada contagem independente.
- A condição `drained` é calculada por SQLite a partir da flag, leases cooperantes e jobs `processing`; o runner de migração após `0002` exige o estado drenado sob lock. Um processo antigo ou escritor direto não cooperante não é coberto pelo protocolo. O procedimento requer isolamento externo de processos/arquivo e reconciliação de chamadas, como reconhecido pela ADR-006.
- O teste existente emprega duas conexões SQLite e processo simulado, mas não demonstra contenda entre processos independentes para ativação/admissão. Cobertura multiprocesso adicional é recomendada; o ensaio não prova operação em múltiplos hosts.
- A CLI usa identificador de operador declarado, não autenticado; a proteção depende do acesso do sistema operacional. O endpoint de descadastro e o webhook recebem 503 durante manutenção; isso não demonstra que o remetente de webhook fará retry ou que a disponibilidade de descadastro está resolvida.
- A análise não demonstra proteção contra alteração direta por administrador do arquivo SQLite, renomeação/substituição concorrente do arquivo, nem bloqueio de rede por si só. Essas fronteiras precisam ser tratadas fora do protocolo cooperante.

## Proveniência dos arquivos revisados

| Arquivo | SHA-256 |
| --- | --- |
| `server/maintenance.mjs` | `fa98962d67243bc4e0e7f6d68da1b2441db57e7e58d60ff7ddbdc66f4e6c24d8` |
| `server/app.mjs` | `8128db40591db5e317a60d7b39f23224cfee1d38c389ca44f3169c8e23eec43c` |
| `server/db.mjs` | `96854181934fc879d8f66a4e3c58a3344611efd48cff49074b1a61b24c93fd4a` |
| `server/index.mjs` | `6508f2975398fe8562d1c3525f583efcb44b3a8fd6cd7e7171fe87606870f26d` |
| `server/migrations/runner.mjs` | `37562760303078c2fca6e3434974b226d0010790290d028e24927399a5ddc17d` |
| `scripts/maintenance-control.mjs` | `d3c7a58f0a33c8ec70546b1fba3860b1dbe5cab5dd2a6a792cfa9d66906ca5` |
| `tests/maintenance-containment.test.mjs` | `b32cf94450b830d21500f848d09df1285a09d4fd57c27ba1b2b18d3a5dbceaa2` |
| `tests/forward-recovery-drill.test.mjs` | `fa057c42eac72613b8e0d0c00ffb8c67b3abdb713ad52e86ad7f7668b44dbb23` |

O banco operacional, configurações reais e provedores não foram consultados ou alterados. Não houve envio nem deploy. A auditoria deve ser repetida se os arquivos de implementação forem alterados.
