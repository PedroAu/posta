# Story 0.2.1 — QA independente do baseline content-addressed `f43158b`

**Escopo e decisão (04/12/2026).** Revisei o commit `f43158bf155d5a6aac53fb406074bf9120fbb4c1` sobre `afccff198c90a96f00c4f3f2bd9dd7eb9409e4ac`, a [Story 0.2.1](../stories/0.2.1.story.md) e o [handoff de topologia](../architecture/spool-v5-topology-and-fd-proof-handoff-20261204.md) integrado a partir de `584e796`. **GO para integrar somente a fixture e a documentação como baseline diagnóstica não selecionável. BLOCK para tratá-la como inventário FD V5, selecionar release/policy ou aceitar AC1–6.** Grants, ingresso, ACK de persistência, `2xx`, `DeleteMessage` e envio continuam bloqueados.

## Evidência reproduzida

- Recriei o artefato em worktree descartável no commit exato `afccff1`, com o builder de `f43158b` copiado sem alterações e `node_modules` local. Copiei `/usr/local/bin/node` da imagem local `node:22.23.5-bookworm` ARM64 (`sha256:7c400d78797d8cbe3f6bb21d2227b86af4cd24b0014cc9f62ff989cc16de988e`); o binário copiado respondeu `v22.23.5` em container Linux. O builder produziu `sha256-5d69da505deee7b3e662329162c57945b42322aa787dafa2ec40b35775efad2e`; `cmp` confirmou que o manifesto gerado é byte a byte igual ao JSON versionado.
- SHA-256 e tamanhos calculados novamente: `node` `bb71f797d1b3d156d012c59b152c413cf7d4940156cafcde28f1731201ceaf1c` / 122295568 bytes; `bundle` `52126b2ce41bb562c33c57be2ef4505b71cda93df950b2b117ce6f56d514a879` / 1448297; `loader` `50455a568b1afd7c484b89cc3996dcd5f5bb45cb14ddd8073e3ee8de9c93125f` / 2142; `bootstrap` `64a07ae1355203c437c2dc0cab67adbeddde8c5a1e843c15e59c0331e8744cce` / 302. O manifesto e o diretório conferem com `5d69da505deee7b3e662329162c57945b42322aa787dafa2ec40b35775efad2e`.
- O JSON versionado e o reconstruído têm `candidateV5=false`, `selectionAllowed=false` e `grantsAllowed=false`. Os hashes das fontes `entry`, `packager` e builder auxiliar também conferem. O entrypoint `scripts/posta-intake-coordinator-context.mjs` não importa nem inicia o adaptador V5; não há neste recorte seleção de bundle/launcher/policy V5.
- Em `node:22.23.5-bookworm`, com rede e capabilities ausentes, filesystem do container somente leitura e diretório temporário descartável, `python3 -B -m unittest discover -s /src/tests -p spool_v5_baseline_fixture_test.py -v` passou **2/2**: ligação de hash/tamanho/flags e rejeição de entrada não ELF/diretório não privado.

## Limites e gates de aceite

O builder recebe o executável como argumento e exige somente ELF no arquivo; a origem e versão do Node da amostra foram estabelecidas nesta reconstrução pela imagem local, não pelo builder. A checagem de limpeza cobre diferenças rastreadas de `scripts/`, `server/` e do builder auxiliar no início e fim, não dependências não rastreadas ou alterações transitórias. Os quatro artefatos binários continuam locais, fora do commit. A reconstrução igual demonstra os bytes desta amostra; não executa o bundle como coordenador.

O handoff `584e796` exige a **mesma composição candidata V5**, cinco processos reais, argv/pins, FD29–31, inventário integral de Node/libuv/SQLite por fase, receipt/probes e política fechada por papéis e cardinalidades. Esta amostra usa o bundle main/V4 atual. Não observa `/proc/<pid>/fd`/`fdinfo`, cgroup, systemd, startup/recovery/teardown nem efeitos de banco. Não há tabela exata de FDs, matcher, allowlist ou negativos sobre a release selecionada. Portanto ela não fecha AC2/AC5 nem promove o `Ready` limitado da story a aceite funcional.

## Gates deste parecer

- `git diff --check`: PASS.
- `npm run lint`: PASS, seis infos e zero erros.
- `npm run typecheck`: PASS.
- `npm run build`: PASS.
- `npm test`: execução geral iniciada e interrompida antes da conclusão para limitar trabalho duplicado; **sem resultado de suíte completa neste parecer**. As falhas de runner no fim do log após `SIGINT` não são resultado funcional dos testes. O relatório do autor do baseline registra 2.306 testes, 2.199 PASS, 107 skips e zero falhas, mas esse total não foi reproduzido nesta revisão.
- `npm run test:python`: suíte completa não repetida; os 2/2 testes Python novos foram reproduzidos em Linux conforme acima.

**File List do parecer:** este relatório e `docs/stories/0.2.1.story.md`. Nenhuma fonte operacional, policy ou release foi alterada.
