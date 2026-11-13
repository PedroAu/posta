# QA independente — corrupção de catálogo nos Nodes 22 e 25

**Data:** 2026-11-05  
**Resultado:** PASS parcial para a adaptação da fixture; não é gate da Story 0.5 nem liberação operacional.

A fixture cria um SQLite em diretório exclusivo sob `tmpdir()`. A corrupção usa uma conexão Python separada com `writable_schema=ON`, com argumentos passados como vetor a `spawnSync`, prazo de cinco segundos e exigência de exatamente uma linha alterada. A validação subsequente usa o `node:sqlite` do processo de teste, tanto na conexão original quanto após reabertura para os casos de bytes NUL e UTF-8 inválido. Os testes também verificam SQL `NULL`, índice extra e nomes duplicados. O `finally` fecha a conexão e remove a fixture nos fluxos exercitados. A busca examinada não encontrou `writable_schema` no runtime `server/`.

- Node 25.8.1: `node --test tests/intake-schema-catalog-integrity.test.mjs` — **3/3**, exit 0.
- Node 22.23.3: `npx --offline --yes node@22.23.3 --test tests/intake-schema-catalog-integrity.test.mjs` — **3/3**, exit 0.
- SHA-256 do teste: `38fd1dfc76a490cce7cdbcd1bdf674f865b388336e87c3fa42976a22d289d7da`.
- SHA-256 de `server/intake/spool-schema.mjs`: `da6206c5c5e0c69bffe24a610babe6030e68e4a3d45d0af46dfc62b7bb4b2563`.

O cenário é de corrupção artificial que exige `python3` e escrita privilegiada na fixture; não prova comportamento da imagem Linux/ARM, alterações concorrentes, durabilidade física ou fencing. A asserção de reabertura aceita tanto recusa pelo SQLite quanto pelo validador e, isoladamente, não distingue a origem da recusa. Nenhum dado operacional, rede ou configuração de runtime foi alterado.
