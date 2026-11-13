# Revisão independente — inspeção autenticada de manutenção

**Data:** 2026-11-05  
**Resultado:** CONCERNS; não é gate de recuperação ou operação.  
**Escopo:** fixtures sintéticas SQLite, sem acesso a banco operacional, rede ou provedor. Os quatro testes dirigidos passaram, exit 0.

## Escrita física de sidecars

Em diretório temporário privado, criei banco WAL, dados e sessão fictícios e fechei a conexão, deixando apenas `x.sqlite`. A execução de `run()` com `DatabaseSync(...,{readOnly:true})` terminou com `readyToResume:false`, mas ao retornar havia também `x.sqlite-wal` e `x.sqlite-shm`. O resultado comprova criação de arquivos auxiliares no filesystem nesse cenário, não escrita lógica em tabelas nem corrupção dos dados. A inspeção não deve ser descrita como ausência de qualquer escrita ou lock físico no filesystem. O comportamento em volume somente leitura e no host real não foi testado. Para uma garantia estrita é necessário escolher e ensaiar snapshot consistente adequado a WAL, inclusive sua cobertura e exclusão; usar `immutable` diretamente em banco ativo pode ignorar WAL e não é solução comprovada.

## Conexão injetada pode sombrear o banco principal

A função exportada `inspectMaintenance(db, ...)` consulta `meta`, `jobs`, `sessions`, `users` e `tenants` sem qualificação `main`. Em fixture de memória, com manutenção ativa e um lease em `main.meta`, criei `temp.meta` com estado ativo e sem lease. A função retornou `leases:0` e `drained:true`, enquanto `main.meta` ainda continha um lease. `readyToResume` permaneceu `false`. O ensaio demonstra informação incorreta quando a função é chamada com conexão já possuindo namespace temporário não confiável; a CLI abre conexão nova e não cria TEMP ou ATTACH, portanto não demonstra exploração da CLI normal ou por HTTP. Recomenda-se recusar namespace TEMP/ATTACH não previsto e/ou qualificar todos os acessos como `main`, preservando a fronteira de conexão confiável e testando alterações concorrentes. Isso não substitui fencing.

## Outros limites

Os testes existentes cobrem sessão expirada, tenant estrangeiro, tentativa `uncertain` após lease encerrado, schema ausente/parcial, minimização de segredos e `readyToResume:false`. A inspeção valida a estrutura 0004, mas não o ledger/checksum, identidade física, estado de gates de outros processos, fencing ou cobertura de eventos. O `busy_timeout=10000` é configurado na CLI; não foi realizado ensaio de timeout físico ou teste de concorrência longa nesta revisão. Não se comprova tratamento de todos os padrões de corrupção, tamanho extremo ou snapshots sob falha física.

## Proveniência SHA-256

| Arquivo | SHA-256 |
| --- | --- |
| `scripts/maintenance-inspect-auth.mjs` | `1e88678316c790c03c3427f7cb41b7697a91adcf2f374c0069155f8db6349f55` |
| `tests/maintenance-inspect-auth.test.mjs` | `e07d67a7796042e6fe0c98a840bf1698ded718210513f81cbe18bbda4b829345` |
| `server/maintenance.mjs` | `133274a6e25c7de9bdbfae8a0aa3b233781dd37b20fef9c20d92109338455d7c` |
| `server/migrations/0004-maintenance-attribution.mjs` | `b51f4ba99afe976e5cb577497080b01f2483702531de28a3e73404d3ed36085a` |

Não houve alteração de código ou dados operacionais. As reproduções usaram processos e diretórios temporários próprios, descartados ao término.
