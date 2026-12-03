# Coordenador: empacotamento restrito e revisão do runtime

Data: 02/12/2026. Escopo: `scripts/posta-intake-coordinator-context.mjs` e
`scripts/package-intake-coordinator-release.py`. Este registro não cobre o ZIP
Lambda, a AWS ou a liberação de envio.

## Evidência reproduzida

Comando executado no worktree atual:

```bash
python3 -m unittest -v \
  tests.package_intake_coordinator_release_test.IntakeReleaseTest.test_actual_coordinator_entry_bundles_under_unchanged_restricted_policy \
  tests.package_intake_coordinator_release_test.IntakeReleaseTest.test_loader_denies_external_file_data_vm_and_unlisted_builtins \
  tests.package_intake_coordinator_release_test.IntakeReleaseTest.test_dynamic_template_create_require_and_concatenated_loader_fail \
  tests.package_intake_coordinator_release_test.IntakeReleaseTest.test_node22_semantic_validation_checks_version_abi_syntax_and_closed_execution
```

Resultado: `4/4 PASS`.

Após a correção do preflight de runtime fechado para carregar loader e bootstrap
por bytes dos descritores pinados (em vez de reutilizar o path `/proc/self/fd/21`),
o root reportou `16/16 PASS` na fatia Python focada do empacotador. Esse número é
evidência delegada do gate do root, não uma repetição independente nesta revisão.

O primeiro teste empacota o entrypoint real com a política existente e verifica
que o metafile só contém builtins permitidos (`node:crypto`, `node:fs`,
`node:path`, `node:sqlite`, `node:util`). O bundle não contém `DynamoDBClient`,
`SQSClient` ou `SESv2Client`, portanto o grafo atual do coordenador não arrasta
o SDK AWS. Os três testes restantes comprovam recusas de loader/política para
arquivo/data/VM, imports dinâmicos, `createRequire`, `eval`, `getBuiltinModule`,
`dlopen` e extensões SQLite, além da validação semântica com o shim Node 22
usado pela suíte.

## Revisão dos controles

- O loader aceita somente as entradas virtuais do bundle, os builtins allowlisted
  e o wrapper SQLite com extensão desabilitada; não resolve caminhos externos.
- O bootstrap remove e congela as superfícies `dlopen`, `getBuiltinModule`,
  `binding` e `_linkedBinding`.
- O cliente de despacho mantém os canais numa `WeakMap`, usa somente o FD 23
  pré-aberto, exige socket não bloqueante e não abre um path Unix. Falha de
  transporte ou resposta inválida quebra o canal e retorna estado incerto; não
  há retry automático nem promoção de gate.
- As bindings V2 são marcadas por `WeakSet`; a resolução conserva os digests
  de pins das testemunhas e o protocolo compara esses digests, bindings, roots,
  geração e handover antes de derivar a identidade.
- A unit candidata do coordenador remove credenciais AWS/SES/SQS, usa
  `PrivateNetwork`, restringe a família a `AF_UNIX`, não recebe o banco principal
  e mantém todos os gates de produção fechados. Isso é uma propriedade do
  artefato candidato, não prova de instalação no servidor.

Hashes dos bytes revisados:

```text
scripts/package-intake-coordinator-release.py  0fd52d6c30889d7edac2ac75eb1a1e8cefe31e2cbd5eea9a63221716a3b23acf
scripts/posta-intake-coordinator-context.mjs   76fc175f1ea5f0e9e942228872fd16fb11799104c12db79ffe4795b69a30795d
server/intake/operational-v2-dispatch-client.mjs 9c5d53d7bef5bc93480368cda26474e438ed5169d9d436b2db0dc0ade72b5815
server/intake/operational-v2-unified-witness-bindings.mjs 52c9cc84ae91588bf241680526b296638fcde7e2311ba4b0442b0b88d68f9616
server/intake/operational-v2-authority-protocol.mjs a01eed2913b8c4c07181340c109e73d64b20611d682575bfbcbcc9984dde9b42
```

## Limites e pendências

Re-QA independente em `node:24-bookworm`, `--network none`, com esbuild Linux
0.28.2 e fontes copiadas para paths Linux produziu o bundle e os hashes:

```text
context.mjs   471777e3700225569e01fe201798395f2ed69fa7c668cb5e517fff63411a10d4
loader.mjs    50455a568b1afd7c484b89cc3996dcd5f5bb45cb14ddd8073e3ee8de9c93125f
bootstrap.mjs 64a07ae1355203c437c2dc0cab67adbeddde8c5a1e843c15e59c0331e8744cce
```

O setup foi então empacotado com o mesmo esbuild Linux e executado em Node
22.23.5, em dois containers novos separados (um por caso), `--network none`.
O resultado independente foi:

```text
context.mjs   471777e3700225569e01fe201798395f2ed69fa7c668cb5e517fff63411a10d4
setup.mjs     8dae27394cbe7ca8b50c9ddc200fac3bd16e6bf6a7469adf879aab4eb5b4cde5
loader.mjs    50455a568b1afd7c484b89cc3996dcd5f5bb45cb14ddd8073e3ee8de9c93125f
bootstrap.mjs 64a07ae1355203c437c2dc0cab67adbeddde8c5a1e843c15e59c0331e8744cce
```

`runtime` passou e `negative-anchor` passou, cada um em container novo. O
preflight fechado real também passou em Node 22.23.5:
`closed-node22-preflight-pass`. O diretório temporário, cópias de esbuild e
containers foram removidos ao final.

Uma tentativa anterior reportada pelo QA falhou com `managed schema unexpected object` em `spool-schema.mjs:67`. Sua causa permanece indeterminada: o root reproduziu também o setup-fonte cru com sucesso nos modos positivo e negative-anchor em Node 22.23.5, e o desenvolvedor reproduziu o setup cru em Node 24.22.0. Os catálogos atuais são idênticos nas duas versões e não possuem o autoíndice suspeitado. Reutilizar estado reproduz a mensagem, mas isso não prova que tenha sido a causa do ensaio anterior. O harness agora recusa diretórios fixos preexistentes antes de inicializar o schema.

Reprodução adicional executada pelo root, uma vez por modo em contêiner novo:

```bash
docker run --rm --network none \
  --mount 'type=bind,src=/Users/pedroaugusto/Documents/Pedro/Emails,dst=/workspace,readonly' \
  --mount 'type=bind,src=/tmp/posta-runtime-compare.CDRPLp/release,dst=/work,readonly' \
  node:22.23.5-bookworm \
  python3 /workspace/tests/linux/run-operational-writable-context-runtime.py \
  /usr/local/bin/node \
  /workspace/tests/helpers/prepare-operational-writable-context-runtime-fixture.mjs \
  /work/context.mjs /work/loader.mjs /work/bootstrap.mjs
# Segundo contêiner: mesmo comando acrescido de negative-anchor.
```

Ambos retornaram exit 0. Bundle usado: `f721e4030015504bf1dbe3f767ff15dfce6e53c1d8e9dd53a2ab72de89cd7cbf`; loader e bootstrap têm os hashes acima. A diferença entre o bundle construído no host e o bundle construído pelo QA em paths Linux está explicitada, sem presumir identidade de bytes. O teste negativo exige encerramento precoce não-zero do filho, ausência de saída e digest do banco inalterado; o harness só então retorna 0. O teste positivo exige permanecer ativo e encerrar por SIGTERM sem erro. Os contêineres foram removidos pelo `--rm`.

Gates completos após a extração compartilhada de testemunhos: Node 1.680 (1.662 PASS, 18 skips); Python 425 (420 PASS, cinco skips); lint/typecheck/build/diff-check sem falhas. Ver [manifesto do incremento](witness-verifier-shared-20261202.json).

Ainda não há prova de systemd instalado, contenção no host AWS, leitura real do
spool, DynamoDB/SQS/SES, implantação, recuperação operacional ou autorização de
envio. O coordenador permanece candidato e o envio deve continuar fechado.
