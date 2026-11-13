# Story 0.4 — Evidência parcial

**Estado:** InProgress; implementação e cobertura incompletas; não é gate de QA.

## Ensaio de reinício em processos distintos — continuação

**Última continuação:** IPC malformado ou ausente é recusado; hardlink, symlink e arquivo ausente durante reidratação são recusados; uma geração anterior é recuperada em novo processo após cada uma das seis falhas pré-rename. Testes dirigidos **11/11**, lint, typecheck, suíte completa **174/174** e build passaram. Hashes finais: helper `0927c032ea24e6552314c24e4396a48c8f7aaf01e034e3077720fc43e1e16f6e`; teste `ce612d081e9219c30661c5ce2823a0f7eaaf69665d9c08368bde207b942c51a7`. O timeout anterior não se repetiu nesta rodada. **EIO/fsync físico: NOT VERIFIED**; as falhas do harness são injetadas. O gate de isolamento externo da Story 0.3 não foi reexecutado para o novo supervisor; revisão independente, fixture de outra instalação e substituição concorrente continuam necessárias. A story permanece InProgress.

**Atualização posterior:** também se exercitou rejeição de identidades de diretório/arquivo, instalação, chave, `key_id` e geração divergentes transmitidos ao segundo filho. Testes dirigidos 10/10, lint e typecheck passaram nos bytes atuais. Hashes atuais: helper `4c79a63f46b851b222e952d5921451e676a23a8075ac33db1b2aa76aadf97a97`; teste `18d67babf9adc250404a492448069ac8463fd3053f0729f0cde614437450abc2`. A suíte completa e o build não foram repetidos após esta última alteração; a falha de timeout descrita abaixo permanece sem conclusão. Testes IPC ausente, aliases reais entre processos, isolamento em contêiner e falha real de I/O seguem pendentes.

Foi acrescentado supervisor sintético confiável que cria a fixture e envia identidade, chave e token exclusivamente por IPC privado a filhos descartáveis. O primeiro filho publica ou sofre uma falha injetada; após seu encerramento, outro PID reidrata a capacidade, valida inodes e consulta a geração. Um teste cobre sete fronteiras pré-publicação, duas fronteiras posteriores ao rename e a publicação concluída. Na execução dirigida, 9/9 testes passaram. Nenhum caminho, chave ou token é passado em argumentos; mensagens sensíveis não são escritas em stdout/stderr. `after-rename` e `after-sync` permanecem declarados `uncertain`, inclusive quando o segundo filho observa a geração.

Hash SHA-256: helper `5ccdbf5c82fe543f1371f292c8a858209934ad3f248aaf556666bba903710eb8`; teste `051a6a49f5b7cdf11298a5fc0ed7c610fc214bf7d4bc15e1dc332f7a2e1b0b68`. `npm run lint` e `npm run typecheck` passaram; `npm test` retornou 171/172: `tests/maintenance-fence-runtime.test.mjs` excedeu o limite de 5 s e não apresentou stderr esperado sob carga. Como o comando foi interrompido pelo fail-fast, o build não foi executado nessa rodada. Isso exige investigação e repetição dos gates; não tratar como regressão comprovadamente resolvida.

Limites: o supervisor/filhos e host são confiáveis; a prova de isolamento externo em contêiner por fixture ainda não foi executada para este teste. `lstat` não elimina troca concorrente entre checagem e abertura SQLite. Falhas são injetadas, não EIO físico ou prova de sobrevivência a queda elétrica. Ainda faltam testes adversariais de mensagens IPC adulteradas/ausentes, identidades e aliases entre processos, chave/instalação divergentes na reidratação e revisão independente. A story permanece `InProgress`.

## Continuação local — geração e corrupção

A resolução passou a exigir `generation` explícita e recusa ausência ou divergência antes de retornar qualquer destinatário. Foram adicionados testes para tenant ou referência histórica incompatível, publicação idêntica determinística e corrupção física do cabeçalho SQLite. Os oito testes dirigidos, lint, typecheck, suíte completa e build retornaram exit 0. Os resultados anteriores são históricos e não validam os bytes atuais:

- `tests/helpers/synthetic-token-index.mjs`: SHA-256 `e7b88fd9af6eb8f5f83964754e77f149f9b03470dc0bbdc8adbc5d623487c7f0`.
- `tests/synthetic-token-index.test.mjs`: SHA-256 `9fd5850a5ff7ed9c9498bcf5f4c7bdb0afc37c9eb56a6dc115f2241fd4ff18b1`.

A capacidade da fixture existe somente em `WeakMap` do processo; a reabertura SQLite nos testes não demonstra recuperação após reinício do processo. Faltam prova de reinício com capacidade segura, falhas efetivas de escrita/sync e revisão abrangente de aliases/schema/privacidade. A conclusão e transferência para revisão continuam bloqueadas até essas evidências.

O helper em `tests/helpers/synthetic-token-index.mjs` cria fixtures temporárias via capacidade, usa dois SQLite, extrai snapshot sintético, calcula HMAC SHA-256 com frame u32 big-endian, registra digest e verificador de chave, constrói geração em arquivo privado e publica com rename/sync. Os testes verificam vetor de frame, bytes exatos, isolamento básico, chave errada, colisão injetada, corrupção e falhas antes/depois de rename.

## Verificação

- `node --test tests/synthetic-token-index.test.mjs`: 6/6 passaram antes da adição de dois pontos de falha aos mesmos testes.
- `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`: exit 0 após os pontos de falha adicionais; saída da suíte foi truncada, portanto não se informa contagem.
- `tests/helpers/synthetic-token-index.mjs`: SHA-256 `f3d1e99f1aa6cf68ed9ae3dabe77e50107f4ec52da23d7d3ecd7f1fd90d577d6`.
- `tests/synthetic-token-index.test.mjs`: SHA-256 `d1eb89e24603397a3308727968351739e19867db6b61058ac09cfd75cd8aa0db`.

## Pendências

1. A resolução ainda não recebe uma geração esperada; portanto não demonstra a recusa explícita de geração divergente exigida no AC4.
2. Reforçar os testes de identidade ausente/tenant incompatível/referência não resolvível, corrupção física, duplicata idêntica e falta de arquivo; demonstrar reinício/processo e falhas reais de escrita/sync em vez de apenas exceções injetadas.
3. Revisar isolamento, atomicidade, semântica de duplicatas, integridade de schema e limites TOCTOU contra os critérios e a fronteira aceita na 0.3. Não inferir de `lstat` uma garantia contra substituição concorrente do mesmo UID.
4. Após correções, repetir todos os gates e o DoD; somente então transferir para InReview e gate independente.

Não foram usados receptor, rede externa, dados operacionais, chave real, provedor, deploy ou envio. Esta evidência não comprova ACK HTTP, índice operacional, recuperação de chaves ou qualquer requisito da Story 0.2.
