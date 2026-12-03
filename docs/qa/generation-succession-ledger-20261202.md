# Ledger de sucessão local V3 — 02/12/2026

Implementação de dados para ADR019, seção «Validação renovável da projeção e sucessão local». Sujeita a QA independente; não abre serviços ou concede autoridade.

## Contrato

`scripts/posta_generation_ledger.py` fornece `validate_succession_request(raw)`, `claim_succession(raw, generation, invocation, boot)` e `inspect_succession_predecessor()`. A claim usa o diretório protegido fixo já existente. O pin devolve apenas `check`, `close` e `claim_sha256`, sem a operação `record_result` de recuperação.

Request canônica JSON ASCII com newline, versão1, protocolo `POSTA_SUPERVISOR_SUCCESSION_REQUEST_V1`. Campos da recuperação mantidos: requestId, predecessorSha256, installationId, storeId=main, generationId, epochId, mainDev, mainIno, mainAnchorSha256, releaseSelectionSha256, authorityAnchorSha256. Acrescenta selectionSha256, migrationSealSha256, handoverSha256, finalizationEvidenceSha256, policyVersion, predecessorGenerationId, predecessorEpochId, recoveryClaimSha256 e recoveryResultSha256. Os dois últimos são ambos null ou ambos SHA256. Extensões, tipos inválidos, geração/epoch reutilizados e formato não canônico são recusados.

O protocolo do elo é `POSTA_SUPERVISOR_SUCCESSION_CLAIM_V1`, distinto de `POSTA_SUPERVISOR_RECOVERY_CLAIM_V1`. Ambos compartilham o namespace histórico `recovery-<predecessorSha256>.claim.json`: **um único slot O_EXCL por predecessor**, inclusive numa disputa entre modos. O prefixo do arquivo não decide o modo; o protocolo estrito decide. O scanner percorre a cadeia inteira, verifica cada request/resultado e recusa órfãos, ramificações, replay, resultado de recuperação anexado a claim normal e alteração de qualquer pin.

`generation.dirty` e `reconciliation.required` permanecem intactos. Escrita completa, fsync do arquivo e fsync do diretório são obrigatórios; falha deixa o arquivo parcial/incerto preservado e fecha retry da mesma seleção/InvocationID. Um pin antigo deixa de ser válido quando um sucessor é acrescentado.

Sucessão após recuperação exige resultado `reconciled` e seus hashes exatos, com instalação/store/geração/epoch predecessor correspondentes. `barrier-installed`, ausência de resultado, `failed` ou `uncertain` não equivalem a reconciliação. IDs de gerações e epochs anteriores não podem ser reintroduzidos como destino.

## Fronteira e limitação temporária

O ledger não observa autoridade remota nem contém processos. O bootstrap deve comprovar contenção de processos/descritores/transportes, validar a seleção V3 e seus materiais pinados, corroborar o head remoto atual antes da claim, repetir as verificações antes de admitir escopos e manter o pin durante toda a geração. O inspector local retorna hashes/mode e `admission:false`, `ack:false`; **não extrai identidade criptográfica do UUID local em dirty**. Essa identidade vem do sourceManifest autenticado.

Não há recibo durável de clean shutdown normal no modelo atual: dirty permanece, e os únicos resultados definidos são de recuperação. Portanto uma claim normal consumida não pode ser retomada por outra claim normal sem recuperação intermediária. Essa restrição é temporária por ausência da prova de encerramento limpo, não uma regra definitiva do produto. Mesmo a primeira transição dirty→normal precisa da prova externa predecessor CLOSED/CONFIRMED; ausência de reconciliation.required não prova limpeza.

`record_reconciliation` legado prende os IDs do dirty original; não deve receber IDs de sucessão para tentar substituir o predecessor. Uma falha da nova geração preserva sua claim e deixa a próxima admissão fechada. A integração do head live pré-claim sob supervisor AF_UNIX está pendente de decisão arquitetural com infraestrutura; nenhum arquivo histórico será aceito como substituto.

## Verificação

- **86/86 PASS** em Linux/container sem rede: ledger legado, recuperação, sucessão, bootstrap e publisher de recuperação. Log `/tmp/posta-succession-linux.log`.
- **200/200 PASS** em repetição de disputas reais entre processos: 100 normal×recovery e 100 recovery×recovery, exatamente um vencedor por fixture.
- Testes novos cobrem claim normal, pin/close/replay, elo normal→recuperação→reconciled→nova geração, reabertura da cadeia, zero downgrade, falha prévia, barreira insuficiente, falhas nos dois fsync e troca do inode predecessor.
- Corrigida descoberta durante disputa: `dup`/`fork` compartilham offset de diretório; cada enumeração agora abre `.` relativamente ao dirfd pinado, criando uma descrição independente. A validação dupla do inventário permanece.
- Lint e typecheck PASS, sem correções automáticas. Último npm test JS anterior:1928 total/1895 PASS/33 skips/0 falhas; este recorte altera apenas Python. `npm run test:python` integral iniciado, sessão43638, log `/tmp/posta-succession-python-full.log`, ainda em curso no handoff.

Não houve AWS, envio, mudança de implantação, início de serviços nem repetição do exercício QA previamente interrompido.
