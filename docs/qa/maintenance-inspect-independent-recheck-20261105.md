# Rechecagem independente — inspeção de manutenção

**Data:** 2026-11-05  
**Resultado:** PASS parcial dos cenários do [parecer anterior](maintenance-inspect-independent-20261105.md), sem gate operacional.  
**Escopo:** fixtures temporárias e SQLite em memória; nenhum banco operacional, rede ou provedor.

## Verificações

- `node --test tests/maintenance-inspect-auth.test.mjs`: **6/6**, exit 0. O teste novo cobre rejeição de TEMP, ATTACH e transação alheia, além de leitura do WAL ativo pela CLI e aviso dos possíveis efeitos físicos.
- Reproduzi independentemente o caso anterior em 0004: com `main.meta` contendo lease, uma tabela `temp.meta` sombreada é recusada antes da inspeção; ATTACH adicional também é recusado. Uma transação pré-existente permaneceu aberta com alteração não confirmada preservada após a recusa.
- Ao remover um trigger de 0004 na fixture, a inspeção retornou `schema_0004_invalid`, contagem de tentativas `null` e `readyToResume:false`. Com namespace íntegro, o lease real foi contado e `drained:false`.
- A CLI continua usando SQLite read-only com `query_only`; o retorno agora declara `sqlite_readonly_may_create_wal_shm_and_locks` e sua explicação diferencia leitura lógica de possíveis efeitos no filesystem. A rechecagem não prova que SQLite deixa de criar sidecars; o teste anterior demonstrou que pode criá-los. Leitura do WAL ativo é preferível a presumir segurança de `immutable` em banco ativo.

## Limites

A checagem TEMP/ATTACH é aplicada na entrada da função e não protege contra código privilegiado que conserva a conexão bruta ou modifique o namespace posteriormente. O relatório ainda não atesta ledger/checksum, estado de gates dos processos reais, estabilidade física, fencing, integridade integral ou cobertura dos eventos. `drained` é a contagem legada, não autorização. Assegurar apenas sintaxe estrutural dos objetos não comprova autenticidade dos dados. Timeout em filesystem real e isolamento do host permanecem sem prova.

## Proveniência SHA-256

| Arquivo | SHA-256 |
| --- | --- |
| `scripts/maintenance-inspect-auth.mjs` | `bd2278312f57491b48b44dae9a0415779e2402ad5b1186ed5cc6371b839ddbe9` |
| `tests/maintenance-inspect-auth.test.mjs` | `6255ac93b85dba371a8f67e156521cbbe1f45edefe3b892a4352089311d85d55` |
| `server/maintenance.mjs` | `133274a6e25c7de9bdbfae8a0aa3b233781dd37b20fef9c20d92109338455d7c` |
| `server/migrations/0004-maintenance-attribution.mjs` | `b51f4ba99afe976e5cb577497080b01f2483702531de28a3e73404d3ed36085a` |

Nenhum arquivo de runtime foi alterado nesta rechecagem.
